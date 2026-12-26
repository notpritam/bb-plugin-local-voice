import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { RecordingStore, type EngineText } from "./recording-store";
import { migrate } from "./schema";
import { InsightsStore, type NewClip } from "./store";

const imported = (o: Partial<NewClip> = {}): NewClip => ({
  at: 1_000, day: "2026-09-15", surface: "cli", language: "English", durationMs: 5000, rawText: "raw", text: "Text.",
  rawWords: 1, words: 1, fixes: 0, fillers: 0, translated: false, polished: true, asrMs: 100, polishMs: 50, engine: "scribe", model: "scribe_v2", ...o,
});
const text = (o: Partial<EngineText> = {}): EngineText => ({
  engine: "scribe", at: 9_000, model: "scribe_v2", language: "English", durationMs: 2000, rawText: "um hello there", text: "Hello there.", translated: false, polished: true, asrMs: 10, polishMs: 5, note: null, ...o,
});

let db: Database.Database;
let store: RecordingStore;
let insights: InsightsStore;
beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
  store = new RecordingStore(db);
  insights = new InsightsStore(db);
});
const create = (o: Partial<Parameters<RecordingStore["create"]>[0]> = {}) =>
  store.create({ uid: "clip-aaaaaaaa", at: 5_000, day: "2026-09-16", surface: "composer", mime: "audio/webm", model: "scribe_v2", now: 5_000, delivered: false, ...o });
const slices = (...parts: string[]) => parts.map((p) => Buffer.from(p));

describe("audio", () => {
  it("stores a slice once, however often it is sent", () => {
    const id = create();
    expect(store.put(id, 0, slices("ab", "cd"), 1)).toBe(2);
    expect(store.put(id, 0, slices("ab", "cd"), 2)).toBe(0);
    expect(store.put(id, 1, slices("cd", "ef"), 3)).toBe(1);
    expect(store.audio(id)).toEqual({ mime: "audio/webm", data: Buffer.from("abcdef") });
    expect(store.clip(id)).toMatchObject({ audioBytes: 6, lastChunkAt: 3, status: "recording" });
  });

  it("knows how far it goes without a gap, and reads no further", () => {
    const id = create();
    expect(store.through(id)).toBe(0);
    expect(store.audio(id)).toBeNull();
    store.put(id, 0, slices("a", "b"), 1);
    store.put(id, 3, slices("d"), 2);
    expect(store.through(id)).toBe(2);
    expect(store.audio(id)!.data.toString()).toBe("ab");
    store.put(id, 2, slices("c"), 3);
    expect(store.through(id)).toBe(4);
    expect(store.audio(id)!.data.toString()).toBe("abcd");
    expect(store.bytes(id, 1, 3).toString()).toBe("bc");
  });

  it("hashes the slices joined, and finds a saved recording by that hash", () => {
    const id = create();
    store.put(id, 0, slices("ab", "cd"), 1);
    const sha = createHash("sha256").update("abcd").digest("hex");
    expect(store.sha256(id, 2)).toBe(sha);
    expect(store.clipBySha(sha)).toBeNull();
    const usual = db.pragma("synchronous", { simple: true });
    store.markSaved(id, sha, 7_000);
    expect(db.pragma("synchronous", { simple: true })).toBe(usual);
    expect(store.clipBySha(sha)).toMatchObject({ id, savedAt: 7_000 });
  });

  it("gives recordings from before hashes were kept one, newest first and a few at a time", () => {
    const make = (uid: string, ...parts: string[]) => {
      const id = create({ uid });
      store.put(id, 0, slices(...parts), 1);
      return id;
    };
    const [old, newer, open, empty] = [make("clip-old00000", "a", "b"), make("clip-newer000", "cd"), make("clip-open0000", "ef"), make("clip-empty000")];
    for (const id of [old, newer, empty]) store.markSaved(id, null, 2);
    const sha = (data: string) => createHash("sha256").update(data).digest("hex");
    expect(store.fillHashes(1)).toBe(1);
    expect([store.clipBySha(sha("cd"))?.id, store.clipBySha(sha("ab"))]).toEqual([newer, null]);
    expect(store.fillHashes(10)).toBe(1);
    expect(store.clipBySha(sha("ab"))?.id).toBe(old);
    // Nothing to hash in one without audio, and one that is still arriving waits for its own.
    expect(store.fillHashes(10)).toBe(0);
    expect(store.clip(open)).toMatchObject({ savedAt: null });
  });
});

describe("texts", () => {
  it("keeps one text per engine and switches between them without transcribing again", () => {
    const id = create();
    store.put(id, 0, slices("a"), 1);
    store.completeJob(id, text());
    store.completeJob(id, text({ engine: "whisper", model: "whisper-large-v3-turbo", rawText: "hello there everyone", text: "Hello there, everyone." }));
    expect(store.clip(id)).toMatchObject({ status: "done", engine: "whisper", text: "Hello there, everyone.", words: 3, engines: expect.arrayContaining(["scribe", "whisper"]) });
    expect(store.showEngine(id, "scribe")).toBe(true);
    expect(store.clip(id)).toMatchObject({ engine: "scribe", text: "Hello there.", words: 2, fixes: 1 });
    expect(insights.totalWords()).toBe(2);
    const other = create({ uid: "clip-bbbbbbbb" });
    expect(store.showEngine(other, "whisper")).toBe(false);
  });

  it("a failed try keeps the audio and any earlier text", () => {
    const id = create();
    store.put(id, 0, slices("a"), 1);
    store.failJob(id, "ElevenLabs down", 60_000);
    expect(store.clip(id)).toMatchObject({ status: "failed", error: "ElevenLabs down", tries: 1, nextTryAt: 60_000, audioBytes: 1 });
    expect(store.dueRetries(59_999, 5)).toHaveLength(0);
    expect(store.dueRetries(60_000, 5)).toHaveLength(1);
    store.completeJob(id, text());
    expect(store.clip(id)).toMatchObject({ status: "done", error: null, tries: 0, nextTryAt: null });
    store.failJob(id, "Whisper stopped", null);
    expect(store.clip(id)).toMatchObject({ status: "done", text: "Hello there.", error: "Whisper stopped" });
  });
});

describe("lists", () => {
  it("pages newest first and searches the text", () => {
    insights.insertClip(imported({ at: 1_000, text: "first note" }));
    insights.insertClip(imported({ at: 2_000, text: "second 100% note" }));
    create({ at: 3_000 });
    expect(store.history({ before: null, limit: 2, query: null }).map((c) => c.at)).toEqual([3_000, 2_000]);
    expect(store.history({ before: 2_000, limit: 2, query: null }).map((c) => c.at)).toEqual([1_000]);
    expect(store.history({ before: null, limit: 10, query: "100%" }).map((c) => c.at)).toEqual([2_000]);
    expect(store.history({ before: null, limit: 10, query: "NOTE" })).toHaveLength(2);
    expect(store.history({ before: null, limit: 10, query: "\\" })).toHaveLength(0);
  });

  it("offers a text nobody has used, once it has settled", () => {
    const id = create();
    store.completeJob(id, text({ at: 9_000 }));
    expect(store.undelivered(0, 8_999, 5)).toHaveLength(0);
    expect(store.undelivered(0, 9_000, 5).map((c) => c.id)).toEqual([id]);
    expect(store.undelivered(5_001, 9_000, 5)).toHaveLength(0);
    store.markDelivered(id, 10_000);
    expect(store.undelivered(0, 9_000, 5)).toHaveLength(0);
    const legacy = create({ uid: "clip-legacy00", delivered: true });
    store.completeJob(legacy, text());
    expect(store.undelivered(0, 99_000, 5)).toHaveLength(0);
  });

  it("offers the text of an interrupted recording at once: no page is waiting for it", () => {
    const [asked, cut] = [create(), create({ uid: "clip-cut00000" })];
    store.end(asked, "stopped", 6_000);
    store.end(cut, "interrupted", 6_000);
    expect(store.undelivered(0, 0, 5)).toHaveLength(0);
    for (const id of [asked, cut]) store.completeJob(id, text({ at: 9_000 }));
    expect(store.undelivered(0, 1_000, 5).map((c) => c.id)).toEqual([cut]);
    store.markDelivered(cut, 9_500);
    expect(store.undelivered(0, 1_000, 5)).toHaveLength(0);
  });

  it("knows which interrupted recordings will still get a text", () => {
    const [asked, cut] = [create(), create({ uid: "clip-cut00000" })];
    const unfinished = () => store.unfinished(0, 5).map((c) => c.id);
    store.end(asked, "stopped", 6_000);
    store.end(cut, "interrupted", 6_000);
    for (const id of [asked, cut]) store.startJob(id, `job-${id}`, 6_000);
    expect(unfinished()).toEqual([cut]);
    expect(store.unfinished(5_001, 5)).toHaveLength(0);
    store.failJob(cut, "ElevenLabs down", 60_000);
    expect(unfinished()).toEqual([cut]);
    store.failJob(cut, "ElevenLabs down", null); // the last try
    expect(unfinished()).toEqual([]);
    store.startJob(cut, "job-again", 7_000);
    store.completeJob(cut, text());
    expect(unfinished()).toEqual([]);
  });
});

describe("retention", () => {
  it("drops the audio of old, complete, transcribed recordings and nothing else", () => {
    const make = (uid: string, at: number) => {
      const id = create({ uid, at });
      store.put(id, 0, slices("x"), at);
      return id;
    };
    const old = make("clip-old00000", 1_000);
    store.markSaved(old, null, 1_000);
    store.completeJob(old, text());
    const failed = make("clip-fail0000", 1_000);
    store.markSaved(failed, null, 1_000);
    store.failJob(failed, "e", null);
    const empty = make("clip-empty000", 1_000);
    store.markSaved(empty, null, 1_000);
    store.completeJob(empty, text({ rawText: "", text: "" }));
    const short = make("clip-short000", 1_000);
    store.markSaved(short, null, 1_000);
    store.completeJob(short, text({ note: "The text looks short." }));
    const partial = make("clip-part0000", 1_000);
    store.completeJob(partial, text());
    const fresh = make("clip-new00000", 9_000);
    store.markSaved(fresh, null, 9_000);
    store.completeJob(fresh, text());
    expect(store.purgeAudio(5_000)).toBe(1);
    expect([old, failed, empty, short, partial, fresh].map((id) => store.audio(id) !== null)).toEqual([false, true, true, true, true, true]);
  });

  it("clearing leaves what is still arriving or being transcribed", () => {
    insights.insertClip(imported());
    const arriving = create();
    store.put(arriving, 0, slices("a"), 1);
    const running = create({ uid: "clip-running0" });
    store.markSaved(running, null, 1);
    store.startJob(running, "clip-running0-1", 1);
    const done = create({ uid: "clip-done0000" });
    store.put(done, 0, slices("b"), 1);
    store.markSaved(done, null, 1);
    store.completeJob(done, text());
    store.clearFinished();
    expect(store.history({ before: null, limit: 10, query: null }).map((c) => c.id).sort()).toEqual([arriving, running]);
    expect(store.audio(arriving)).not.toBeNull();
    expect(db.prepare("SELECT COUNT(*) AS n FROM clip_texts").get()).toEqual({ n: 0 });
  });
});

describe("migration", () => {
  it("takes a version 3 database along: old rows are finished business, their text is kept per engine", () => {
    const old = new Database(":memory:");
    migrate(old);
    // Back to what 1.4 left behind.
    old.exec("DROP TABLE clip_texts; DROP INDEX clips_sha256; DROP INDEX clips_job;");
    for (const column of ["last_chunk_at", "ended_at", "end_reason", "sha256", "saved_at", "note", "job", "job_at", "tries", "next_try_at", "delivered_at"]) old.exec(`ALTER TABLE clips DROP COLUMN ${column}`);
    old.pragma("user_version = 3");
    const insert = old.prepare(
      `INSERT INTO clips (at, day, surface, language, duration_ms, raw_text, text, raw_words, words, fixes, fillers, translated, polished, engine, model, status, uid, attempts)
       VALUES (?, '2026-12-25', 'composer', 'English', 1000, ?, ?, 1, 1, 0, 0, 0, 0, ?, 'm', ?, ?, 1)`,
    );
    insert.run(1, "hi", "Hi.", "scribe", "done", "clip-00000001");
    insert.run(2, "", "", "scribe", "failed", "clip-00000002");
    insert.run(3, "", "", "scribe", "recording", "clip-00000003");
    old.prepare("INSERT INTO clip_audio VALUES (2, 0, ?, 3, 2)").run(Buffer.from("abc"));
    migrate(old);
    const s = new RecordingStore(old);
    expect(s.clip(1)).toMatchObject({ status: "done", engines: ["scribe"], savedAt: 1, text: "Hi." });
    expect(s.clip(2)).toMatchObject({ status: "failed", savedAt: 2, nextTryAt: null, audioBytes: 3 });
    expect(s.clip(3)).toMatchObject({ status: "recording", savedAt: null });
    expect(s.undelivered(0, 1e15, 10)).toHaveLength(0);
    expect(old.pragma("user_version", { simple: true })).toBe(4);
  });
});
