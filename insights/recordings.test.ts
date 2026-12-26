// The server's side of a recording, driven through its RPCs the way a device
// does it. Each of the ways recordings used to get lost has a test here.
import { createHash } from "node:crypto";
import os from "node:os";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { DISCARDED_DAYS, IDLE_MS } from "./recordings";
import { RETRY_AFTER_MS } from "./jobs";

const uid = "clip-abcdefgh";
const b64 = (text: string | Uint8Array) => Buffer.from(text as string).toString("base64");
const sha = (text: string | Uint8Array) => createHash("sha256").update(text as string).digest("hex");

type HostCall = { method: string; input: Record<string, unknown> };
let hostRpc: ReturnType<typeof vi.fn<(call: HostCall) => Promise<unknown>>>;
/** Jobs the pretend host is on. */
let active: Set<string>;
let harness: ReturnType<typeof createFakePluginHost>["harness"];

beforeEach(async () => {
  active = new Set();
  hostRpc = vi.fn(async ({ method, input }: HostCall) => {
    if (method === "recStart") active.add(input.id as string);
    if (method === "recCancel") active.delete(input.id as string);
    if (method === "recActive") return { ids: [...active] };
    return { ok: true };
  });
  const host = createFakePluginHost({
    pluginId: "local-voice",
    experimental_hostEntry: true,
    sdk: { system: { config: async () => ({ primaryHostId: "host-1" }) }, plugins: { experimental_discoverRpc: async () => [] } },
    experimental_callHostRpc: hostRpc as never,
  });
  harness = host.harness;
  await plugin(host.bb);
});
afterEach(async () => {
  vi.useRealTimers();
  await harness.lifecycle.dispose();
});

const call = (method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<any>;
const open = (o: Record<string, unknown> = {}) => call("rec_open", { uid, surface: "composer", mime: "audio/webm", startedAt: Date.now(), live: true, ...o });
const put = (seq: number, ...slices: string[]) => call("rec_put", { uid, seq, data: slices.map(b64) });
const close = (all: string[], o: Record<string, unknown> = {}) => call("rec_close", { uid, seq: all.length, data: [], slices: all.length, sha256: sha(all.join("")), reason: "stopped", wait: false, ...o });
const clips = async () => (await call("history_list", { before: null, limit: 20, query: null })).clips as any[];
const hostCalls = (method?: string) => (harness.inspection.experimental_hostRpcCalls as unknown as HostCall[]).filter((c) => method === undefined || c.method === method);
const lastJob = () => hostCalls("recStart").at(-1)!.input.id as string;
const answer = async (o: Record<string, unknown> = {}) => {
  const id = (o.id as string | undefined) ?? lastJob();
  active.delete(id);
  await harness.behavior.experimental_emitHostSignal("host-1", "rec", {
    ok: true, id, at: 1, engine: "scribe", model: "scribe_v2", language: "English", durationMs: 4000, rawText: "um it works", text: "It works.", polished: true, translated: false, asrMs: 9, polishMs: 4, chunks: 1, note: null, ...o,
  });
};
const failure = async (message: string, code = "asr_failed", id = lastJob()) => {
  active.delete(id);
  await harness.behavior.experimental_emitHostSignal("host-1", "rec", { ok: false, id, at: 1, code, message });
};
/** One round of the background check. */
const tick = async () => {
  const service = harness.behavior.runService("recordings");
  await new Promise((resolve) => setTimeout(resolve, 5));
  service.controller.abort();
  await service.done;
};

describe("while recording", () => {
  it("stores every slice before it answers, streams it on, and gives back the text at the end", async () => {
    expect(await open()).toEqual({ ok: true, id: 1, through: 0, saved: false });
    expect(await put(0, "ab", "cd")).toEqual({ ok: true, through: 2 });
    expect(await clips()).toMatchObject([{ status: "recording", audioBytes: 4, saved: false }]);
    const closing = call("rec_close", { uid, seq: 2, data: [b64("ef")], slices: 3, sha256: sha("abcdef"), reason: "stopped", wait: true });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));
    // The live job heard all of it, in order; nothing was sent twice.
    expect(hostCalls("recStart")).toHaveLength(1);
    expect(hostCalls("recStart")[0]!.input).toMatchObject({ live: true, engines: ["scribe", "whisper"] });
    expect(Buffer.concat(hostCalls("recAppend").map((c) => Buffer.from(c.input.data as string, "base64"))).toString()).toBe("abcdef");
    await answer();
    expect(await closing).toEqual({ ok: true, saved: true, id: 1, result: { status: "done", id: 1, text: "It works.", note: null } });
    expect(await clips()).toMatchObject([{ status: "done", saved: true, engine: "scribe", engines: ["scribe"], words: 2 }]);
  });

  it("a reply that got lost costs nothing: the same slices again change nothing", async () => {
    await open();
    await put(0, "ab", "cd");
    expect(await put(0, "ab", "cd")).toEqual({ ok: true, through: 2 });
    expect(await open()).toEqual({ ok: true, id: 1, through: 2, saved: false });
    expect(await clips()).toMatchObject([{ audioBytes: 4 }]);
  });

  it("asks for what is missing and says saved only when the hash matches", async () => {
    await open();
    await put(0, "ab");
    await put(2, "ef"); // slice 1 got lost on the way
    expect(await close(["ab", "cd", "ef"])).toEqual({ ok: true, saved: false, through: 1 });
    expect(await put(1, "cd")).toEqual({ ok: true, through: 3 });
    expect(await close(["ab", "cd", "XX"])).toMatchObject({ ok: false, code: "mismatch" });
    expect(await clips()).toMatchObject([{ saved: false }]);
    expect(await close(["ab", "cd", "ef"])).toEqual({ ok: true, saved: true, id: 1, result: null });
    expect(await close(["ab", "cd", "ef"])).toMatchObject({ ok: true, saved: true }); // again is fine
    expect(hostCalls("recFinish")).toHaveLength(1);
  });

  it("takes a long recording: 30 minutes in slices, larger than any one call may be", async () => {
    await open({ live: false });
    const slice = new Uint8Array(400_000).fill(7);
    for (let i = 0; i < 24; i += 1) expect(await call("rec_put", { uid, seq: i, data: [b64(slice)] })).toEqual({ ok: true, through: i + 1 });
    const whole = new Uint8Array(24 * 400_000).fill(7);
    expect(await call("rec_close", { uid, seq: 24, data: [], slices: 24, sha256: sha(whole), reason: "stopped", wait: false })).toMatchObject({ saved: true });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));
    const sent = hostCalls("recAppend").map((c) => c.input.data as string);
    expect(sent.length).toBe(3); // 9.6 MB in ≤ 4 MiB calls
    expect(Buffer.concat(sent.map((d) => Buffer.from(d, "base64"))).length).toBe(whole.length);
  });

  it("goes on past ten minutes, and past any gap in the network, without being closed on the user", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await open();
    for (let minute = 0; minute < 25; minute += 1) {
      vi.setSystemTime(Date.now() + 60_000);
      expect(await put(minute, "x")).toEqual({ ok: true, through: minute + 1 });
      await tick();
    }
    expect(await clips()).toMatchObject([{ status: "recording", audioBytes: 25 }]);
  });

  it("keeps recording when the host is away, and transcribes from the stored audio afterwards", async () => {
    hostRpc.mockImplementation(async () => Promise.reject(new Error("daemon offline")));
    await open();
    await put(0, "ab");
    await put(1, "cd");
    expect(await close(["ab", "cd"], { wait: true })).toMatchObject({ saved: true, result: { status: "failed", message: expect.stringContaining("daemon offline") } });
    expect(await clips()).toMatchObject([{ status: "failed", audioBytes: 4, nextTryAt: expect.any(Number) }]);
  });

  it("switches to the stored audio when the live job breaks half way", async () => {
    let appends = 0;
    hostRpc.mockImplementation(async ({ method }) => (method === "recAppend" && (appends += 1) === 1 ? { ok: false, message: "No recording in progress." } : { ok: true }));
    await open();
    await put(0, "ab");
    await put(1, "cd");
    await close(["ab", "cd"]);
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));
    expect(hostCalls("recStart").map((c) => c.input.live)).toEqual([true, false]);
    expect(Buffer.from(hostCalls("recAppend").at(-1)!.input.data as string, "base64").toString()).toBe("abcd");
  });

  it("tells the device when the disk is full, so it keeps its copy", async () => {
    await open();
    const db = (await import("./recording-store")).RecordingStore.prototype;
    const full = vi.spyOn(db, "put").mockImplementation(() => {
      throw Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    });
    expect(await put(0, "ab")).toEqual({ ok: false, code: "storage_full", message: `${os.hostname()}'s disk is full.` });
    full.mockRestore();
    expect(await put(0, "ab")).toEqual({ ok: true, through: 1 });
  });
});

describe("the device goes away", () => {
  it("transcribes what arrived, then takes the rest when it is back and transcribes all of it", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await open();
    await put(0, "ab", "cd");
    vi.setSystemTime(Date.now() + IDLE_MS + 1000);
    await tick();
    expect(await clips()).toMatchObject([{ status: "transcribing", endReason: "interrupted", saved: false }]);
    await answer({ text: "The first half." });
    expect(await clips()).toMatchObject([{ status: "done", text: "The first half.", saved: false, endReason: "interrupted" }]);

    // Back online hours later: only the missing slices go up.
    vi.setSystemTime(Date.now() + 5 * 3_600_000);
    expect(await open()).toEqual({ ok: true, id: 1, through: 2, saved: false });
    expect(await put(2, "ef")).toEqual({ ok: true, through: 3 });
    expect(await clips()).toMatchObject([{ status: "recording" }]);
    expect(await close(["ab", "cd", "ef"], { reason: "interrupted" })).toMatchObject({ saved: true });
    await vi.waitFor(() => expect(Buffer.from(hostCalls("recAppend").at(-1)!.input.data as string, "base64").toString()).toBe("abcdef"));
    await answer({ text: "The first half and the second." });
    expect(await clips()).toMatchObject([{ status: "done", saved: true, text: "The first half and the second." }]);
  });

  it("ignores the answer about half a recording once the rest is arriving", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await open();
    await put(0, "ab");
    vi.setSystemTime(Date.now() + IDLE_MS + 1000);
    await tick();
    const half = lastJob();
    await put(1, "cd");
    await answer({ id: half, text: "Half." });
    expect(await clips()).toMatchObject([{ status: "recording", text: "" }]);
  });

  it("keeps a place for a recording none of which has arrived", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await open();
    vi.setSystemTime(Date.now() + IDLE_MS + 1000);
    await tick();
    expect(await clips()).toMatchObject([{ status: "kept", audioBytes: 0, error: expect.stringContaining("Nothing has arrived yet") }]);
    await put(0, "ab");
    expect(await clips()).toMatchObject([{ status: "recording", error: null }]);
  });

  it("dates a recording by when it was made, not by when it arrived, and never in the future", async () => {
    const made = Date.now() - 3 * 3_600_000;
    await open({ startedAt: made });
    await call("rec_open", { uid: "clip-fastclock", surface: "field", mime: "audio/webm", startedAt: Date.now() + 9_000_000, live: false });
    const [ahead, first] = await clips();
    expect(first.at).toBe(made);
    expect(ahead.at).toBeLessThanOrEqual(Date.now());
  });
});

describe("transcription", () => {
  const saved = async () => {
    await open({ live: false });
    await put(0, "ab", "cd");
    await close(["ab", "cd"]);
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));
  };

  it("a failure keeps the audio and is tried again on its own, less and less often", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await saved();
    for (const [i, delay] of RETRY_AFTER_MS.entries()) {
      await failure("ElevenLabs could not be reached. Whisper did not finish in time.");
      expect(await clips()).toMatchObject([{ status: "failed", audioBytes: 4, nextTryAt: Date.now() + delay }]);
      vi.setSystemTime(Date.now() + delay - 1000);
      await tick();
      expect(hostCalls("recStart")).toHaveLength(i + 1);
      vi.setSystemTime(Date.now() + 1000);
      await tick();
      await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(i + 2));
    }
    await failure("Still down.");
    expect(await clips()).toMatchObject([{ status: "failed", nextTryAt: null, audioBytes: 4 }]);
    expect(await call("clip_transcribe", { id: 1, engine: "auto", fresh: true })).toEqual({ ok: true });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(RETRY_AFTER_MS.length + 2));
    await answer();
    expect(await clips()).toMatchObject([{ status: "done", text: "It works." }]);
  });

  it("does not repeat what cannot change: no words stays no words until asked", async () => {
    await saved();
    await failure("No words were recognised.", "no_words");
    expect(await clips()).toMatchObject([{ status: "failed", error: "No words were recognised.", nextTryAt: null, audioBytes: 4 }]);
  });

  it("switches between ElevenLabs and Whisper, transcribing only the first time", async () => {
    await saved();
    await answer({ text: "From ElevenLabs." });
    await call("clip_transcribe", { id: 1, engine: "whisper", fresh: false });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(2));
    expect(hostCalls("recStart").at(-1)!.input).toMatchObject({ engines: ["whisper"], live: false });
    // The old text stays on screen while Whisper works.
    expect(await clips()).toMatchObject([{ status: "transcribing", text: "From ElevenLabs." }]);
    await answer({ engine: "whisper", model: "whisper-large-v3-turbo", text: "From Whisper." });
    expect(await clips()).toMatchObject([{ status: "done", engine: "whisper", text: "From Whisper.", engines: expect.arrayContaining(["scribe", "whisper"]) }]);
    await call("clip_transcribe", { id: 1, engine: "scribe", fresh: false });
    expect(await clips()).toMatchObject([{ status: "done", engine: "scribe", text: "From ElevenLabs." }]);
    expect(hostCalls("recStart")).toHaveLength(2);
  });

  it("a second engine that fails leaves the first one's text alone", async () => {
    await saved();
    await answer({ text: "From ElevenLabs." });
    await call("clip_transcribe", { id: 1, engine: "whisper", fresh: false });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(2));
    await failure("No Whisper model is on this machine.");
    expect(await clips()).toMatchObject([{ status: "done", text: "From ElevenLabs.", error: "No Whisper model is on this machine.", nextTryAt: null }]);
  });

  it("shows which engine is at work, and why it moved on", async () => {
    await saved();
    await harness.behavior.experimental_emitHostSignal("host-1", "recStage", { id: lastJob(), engine: "whisper", why: "ElevenLabs could not be reached." });
    expect(await clips()).toMatchObject([{ status: "transcribing", stage: { engine: "whisper", why: "ElevenLabs could not be reached." } }]);
    await answer();
    expect(await clips()).toMatchObject([{ stage: null }]);
  });

  it("starts over when the host lost the job, but not while the job is alive", async () => {
    await saved();
    await tick();
    await tick();
    await tick();
    expect(hostCalls("recStart")).toHaveLength(1);
    active.clear(); // the worker restarted
    await tick(); // its answer may still be on the way
    expect(hostCalls("recStart")).toHaveLength(1);
    await tick();
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(2));
    await answer();
    expect(await clips()).toMatchObject([{ status: "done" }]);
  });

  it("uses Whisper alone when that is the setting, live included", async () => {
    expect(await call("voice_mode", { mode: "whisper" })).toEqual({ mode: "whisper" });
    expect(await call("voice_status", null)).toEqual({ server: expect.any(String), mode: "whisper", cleanUpProblem: null });
    await open();
    await vi.waitFor(() => expect(hostCalls("recStart")).toHaveLength(1));
    expect(hostCalls("recStart")[0]!.input).toMatchObject({ live: true, engines: ["whisper"] });
  });
});

describe("what the user does with it", () => {
  it("a recording thrown away stays a week, untranscribed, and can still be brought back", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await open();
    await put(0, "ab");
    await close(["ab"], { reason: "cancelled" });
    expect(await clips()).toMatchObject([{ status: "kept", endReason: "cancelled", saved: true, audioBytes: 2 }]);
    expect(hostCalls("recFinish")).toHaveLength(0);
    expect(hostCalls("recCancel")).toHaveLength(1);
    // bb asks for its text after all.
    await close(["ab"], { reason: "stopped" });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));

    await call("rec_open", { uid: "clip-discarded", surface: "composer", mime: "audio/webm", startedAt: Date.now(), live: false });
    await call("rec_close", { uid: "clip-discarded", seq: 0, data: [b64("zz")], slices: 1, sha256: sha("zz"), reason: "cancelled", wait: false });
    vi.setSystemTime(Date.now() + (DISCARDED_DAYS - 1) * 86_400_000);
    await harness.behavior.runSchedule("audio-retention");
    expect(await clips()).toHaveLength(2);
    vi.setSystemTime(Date.now() + 2 * 86_400_000);
    await harness.behavior.runSchedule("audio-retention");
    expect((await clips()).map((c) => c.uid)).toEqual([uid]);
  });

  it("forgets a slip of the finger", async () => {
    await open();
    await put(0, "a");
    expect(await call("rec_drop", { uid })).toEqual({ ok: true });
    expect(await clips()).toEqual([]);
    expect(await put(1, "b")).toMatchObject({ ok: false, code: "unknown" });
  });

  it("offers a text the page never picked up, until it is used", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await open();
    await put(0, "ab");
    await close(["ab"]);
    await answer();
    expect(await call("rec_offers", null)).toEqual({ offers: [], making: [] }); // the page is probably just inserting it
    vi.setSystemTime(Date.now() + 10_000);
    expect(await call("rec_offers", null)).toEqual({ offers: [{ id: 1, uid, at: expect.any(Number), durationMs: 4000, text: "It works." }], making: [] });
    await call("rec_seen", { id: 1 });
    expect(await call("rec_offers", null)).toEqual({ offers: [], making: [] });
  });

  it("says that an interrupted recording is being worked on, from the moment it is here until its text is", async () => {
    await open();
    await put(0, "ab");
    await call("rec_close", { uid, seq: 1, data: [], slices: 1, sha256: sha("ab"), reason: "interrupted", wait: false });
    const making = { id: 1, uid, at: expect.any(Number) };
    expect(await call("rec_offers", null)).toEqual({ offers: [], making: [{ ...making, nextTryAt: null }] });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));
    await failure("Both engines are down.");
    expect(await call("rec_offers", null)).toEqual({ offers: [], making: [{ ...making, nextTryAt: expect.any(Number) }] });
    await call("clip_transcribe", { id: 1, engine: "auto", fresh: true });
    expect(await call("rec_offers", null)).toEqual({ offers: [], making: [{ ...making, nextTryAt: null }] });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(2));
    await answer();
    expect(await call("rec_offers", null)).toEqual({ offers: [expect.objectContaining({ id: 1, text: "It works." })], making: [] });
  });

  it("finds the same audio again by its hash, so bb's own Retry gets the text at once", async () => {
    await open();
    await put(0, "ab");
    expect(await call("rec_find", { sha256: sha("ab") })).toEqual({ clip: null });
    await close(["ab"]);
    expect(await call("rec_find", { sha256: sha("ab") })).toEqual({ clip: { id: 1, uid } });
  });

  it("deletes on request, and whoever waits for the text hears about it", async () => {
    await open();
    await put(0, "ab");
    await close(["ab"]);
    const waiting = call("clip_wait", { id: 1 });
    expect(await call("clip_delete", { id: 1 })).toEqual({ ok: true });
    expect(await waiting).toMatchObject({ status: "failed", message: "That recording is gone." });
    expect((await harness.behavior.fetchHttp("GET", "/clip-audio?id=1")).status).toBe(404);
  });

  it("clearing the list does not touch a recording that is still going", async () => {
    await open();
    await put(0, "ab");
    await call("insights_clear", null);
    expect(await clips()).toMatchObject([{ status: "recording", audioBytes: 2 }]);
  });
});

describe("a page from before the update", () => {
  it("still records, finishes with a tail, and gets its text", async () => {
    expect(await call("rec_start", { uid, surface: "composer", mime: "audio/webm" })).toEqual({ ok: true, id: 1 });
    await call("rec_append", { uid, seq: 0, data: b64("abc") });
    const finishing = call("rec_finish", { uid, appends: 2, tail: b64("ghi"), wait: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hostCalls("recFinish")).toHaveLength(0); // waits for the append still on its way
    await call("rec_append", { uid, seq: 1, data: b64("def") });
    await vi.waitFor(() => expect(hostCalls("recFinish")).toHaveLength(1));
    expect(Buffer.concat(hostCalls("recAppend").map((c) => Buffer.from(c.input.data as string, "base64"))).toString()).toBe("abcdefghi");
    await answer();
    expect(await finishing).toEqual({ ok: true, result: { status: "done", id: 1, text: "It works.", note: null } });
    expect(await call("rec_result", { uid })).toMatchObject({ status: "done" });
  });

  it("can send a five-minute recording whole (this is what used to be refused)", async () => {
    const file = new Uint8Array(2_700_000).fill(3);
    await call("rec_start", { uid, surface: "composer", mime: "audio/mp4" });
    expect(await call("rec_finish", { uid, appends: 0, tail: b64(file) })).toEqual({ ok: true });
    expect(await clips()).toMatchObject([{ status: "transcribing", audioBytes: 2_700_000, saved: true }]);
    expect(await call("rec_transcribe", { uid: "clip-wholefile", surface: "field", mime: "audio/mp4", data: b64(file) })).toEqual({ ok: true, id: 2 });
  });

  it("cannot delete a recording any more, only put it aside", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    await call("rec_start", { uid, surface: "composer", mime: "audio/webm" });
    await call("rec_append", { uid, seq: 0, data: b64("abc") });
    vi.setSystemTime(Date.now() + 20_000);
    expect(await call("rec_cancel", { uid })).toEqual({ ok: true });
    expect(await clips()).toMatchObject([{ status: "kept", endReason: "cancelled", audioBytes: 3 }]);
    expect(await call("clip_retry", { id: 1 })).toEqual({ ok: true });
  });
});
