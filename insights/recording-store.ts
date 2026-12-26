// Recordings in SQLite: a row from the first moment, its audio as numbered
// slices beside it, and one text per engine. A slice is stored under the number
// the device gave it, so sending it again changes nothing.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { EngineName } from "../whole.js";
import type { Surface } from "./clip.js";
import { actualMime } from "./mime.js";
import { countWords, fillerCount, wordEdits } from "./text.js";

/** `kept`: audio only, by choice (a recording the user threw away stays a week) or because none has arrived yet. */
export type ClipStatus = "recording" | "transcribing" | "done" | "failed" | "kept";
export type EndReason = "stopped" | "cancelled" | "interrupted";

export interface ClipRow {
  id: number;
  uid: string | null;
  at: number;
  day: string;
  surface: Surface;
  language: string | null;
  durationMs: number;
  rawText: string;
  text: string;
  words: number;
  fixes: number;
  translated: boolean;
  polished: boolean;
  asrMs: number | null;
  polishMs: number | null;
  engine: string;
  model: string;
  status: ClipStatus;
  error: string | null;
  mime: string | null;
  attempts: number;
  audioBytes: number;
  lastChunkAt: number | null;
  endReason: EndReason | null;
  /** When the whole recording was here and its hash matched the device's. */
  savedAt: number | null;
  /** Set when the text may be incomplete. */
  note: string | null;
  /** The transcription job whose answer counts. */
  job: string | null;
  tries: number;
  nextTryAt: number | null;
  /** Engines whose text is kept. */
  engines: EngineName[];
}

export interface EngineText {
  engine: EngineName;
  at: number;
  model: string;
  language: string | null;
  durationMs: number;
  rawText: string;
  text: string;
  translated: boolean;
  polished: boolean;
  asrMs: number | null;
  polishMs: number | null;
  note: string | null;
}

interface ClipDbRow {
  id: number; uid: string | null; at: number; day: string; surface: Surface; language: string | null; duration_ms: number; raw_text: string; text: string;
  words: number; fixes: number; translated: number; polished: number; asr_ms: number | null; polish_ms: number | null; engine: string; model: string;
  status: ClipStatus; error: string | null; mime: string | null; attempts: number; audio_bytes: number | null; last_chunk_at: number | null;
  end_reason: EndReason | null; saved_at: number | null; note: string | null; job: string | null; tries: number; next_try_at: number | null; engines: string | null;
}
interface TextDbRow {
  engine: EngineName; at: number; model: string; language: string | null; duration_ms: number; raw_text: string; text: string;
  translated: number; polished: number; asr_ms: number | null; polish_ms: number | null; note: string | null;
}

const CLIP_SELECT = `SELECT c.id, c.uid, c.at, c.day, c.surface, c.language, c.duration_ms, c.raw_text, c.text, c.words, c.fixes, c.translated, c.polished, c.asr_ms, c.polish_ms,
  c.engine, c.model, c.status, c.error, c.mime, c.attempts, c.last_chunk_at, c.end_reason, c.saved_at, c.note, c.job, c.tries, c.next_try_at,
  (SELECT SUM(bytes) FROM clip_audio a WHERE a.clip_id = c.id) AS audio_bytes,
  (SELECT GROUP_CONCAT(engine) FROM clip_texts t WHERE t.clip_id = c.id) AS engines FROM clips c`;

function toClipRow(r: ClipDbRow): ClipRow {
  return {
    id: r.id,
    uid: r.uid,
    at: r.at,
    day: r.day,
    surface: r.surface,
    language: r.language,
    durationMs: r.duration_ms,
    rawText: r.raw_text,
    text: r.text,
    words: r.words,
    fixes: r.fixes,
    translated: r.translated === 1,
    polished: r.polished === 1,
    asrMs: r.asr_ms,
    polishMs: r.polish_ms,
    engine: r.engine,
    model: r.model,
    status: r.status,
    error: r.error,
    mime: r.mime,
    attempts: r.attempts,
    audioBytes: r.audio_bytes ?? 0,
    lastChunkAt: r.last_chunk_at,
    endReason: r.end_reason,
    savedAt: r.saved_at,
    note: r.note,
    job: r.job,
    tries: r.tries,
    nextTryAt: r.next_try_at,
    engines: r.engines === null ? [] : (r.engines.split(",") as EngineName[]),
  };
}

export class RecordingStore {
  constructor(private readonly db: Database.Database) {}

  // ---- rows
  create(r: { uid: string; at: number; day: string; surface: Surface; mime: string; model: string; now: number; delivered: boolean }): number {
    const result = this.db
      .prepare(
        `INSERT INTO clips (at, day, surface, language, duration_ms, raw_text, text, raw_words, words, fixes, fillers, translated, polished, asr_ms, polish_ms, engine, model, status, mime, attempts, uid, last_chunk_at, delivered_at)
         VALUES (@at, @day, @surface, NULL, 0, '', '', 0, 0, 0, 0, 0, 0, NULL, NULL, 'scribe', @model, 'recording', @mime, 0, @uid, @now, @deliveredAt)`,
      )
      .run({ uid: r.uid, at: r.at, day: r.day, surface: r.surface, mime: r.mime, model: r.model, now: r.now, deliveredAt: r.delivered ? r.now : null });
    return Number(result.lastInsertRowid);
  }

  clip(id: number): ClipRow | null {
    return this.one("c.id = ?", id);
  }
  clipByUid(uid: string): ClipRow | null {
    return this.one("c.uid = ?", uid);
  }
  clipByJob(job: string): ClipRow | null {
    return this.one("c.job = ?", job);
  }
  /** A recording that is here in full, by the hash of its audio. */
  clipBySha(sha256: string): ClipRow | null {
    return this.one("c.sha256 = ? AND c.saved_at IS NOT NULL ORDER BY c.id DESC LIMIT 1", sha256);
  }
  private one(where: string, value: string | number): ClipRow | null {
    const row = this.db.prepare(`${CLIP_SELECT} WHERE ${where}`).get(value) as ClipDbRow | undefined;
    return row === undefined ? null : toClipRow(row);
  }
  private many(where: string, ...values: (string | number)[]): ClipRow[] {
    return (this.db.prepare(`${CLIP_SELECT} WHERE ${where}`).all(...values) as ClipDbRow[]).map(toClipRow);
  }

  delete(id: number): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM clip_audio WHERE clip_id = ?").run(id);
      this.db.prepare("DELETE FROM clip_texts WHERE clip_id = ?").run(id);
      this.db.prepare("DELETE FROM clips WHERE id = ?").run(id);
    })();
  }

  // ---- audio
  /** Store slices `first`, `first + 1`, …; ones already here are left alone. Returns how many were new. */
  put(id: number, first: number, slices: readonly Buffer[], now: number): number {
    if (slices.length === 0) return 0;
    const insert = this.db.prepare("INSERT OR IGNORE INTO clip_audio (clip_id, seq, data, bytes, updated_at) VALUES (?, ?, ?, ?, ?)");
    const touch = this.db.prepare("UPDATE clips SET last_chunk_at = ? WHERE id = ?");
    return this.db.transaction(() => {
      let added = 0;
      slices.forEach((slice, i) => {
        added += insert.run(id, first + i, slice, slice.length, now).changes;
      });
      touch.run(now, id);
      return added;
    })();
  }

  /** How many slices are here without a gap, counted from the first: the number the device sends next. */
  through(id: number): number {
    const all = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(seq), -1) AS last FROM clip_audio WHERE clip_id = ?").get(id) as { n: number; last: number };
    if (all.last === all.n - 1) return all.n;
    let next = 0;
    for (const { seq } of this.db.prepare("SELECT seq FROM clip_audio WHERE clip_id = ? ORDER BY seq ASC").iterate(id) as IterableIterator<{ seq: number }>) {
      if (seq !== next) break;
      next += 1;
    }
    return next;
  }

  /** Slices `from` up to (not including) `to`, joined. */
  bytes(id: number, from: number, to: number): Buffer {
    const parts = this.db.prepare("SELECT data FROM clip_audio WHERE clip_id = ? AND seq >= ? AND seq < ? ORDER BY seq ASC").all(id, from, to) as { data: Buffer }[];
    return Buffer.concat(parts.map((p) => p.data));
  }

  /** The recording as far as it is here without a gap (a container cannot be read past one). */
  audio(id: number): { mime: string; data: Buffer } | null {
    const data = this.bytes(id, 0, this.through(id));
    if (data.length === 0) return null;
    const mime = (this.db.prepare("SELECT mime FROM clips WHERE id = ?").get(id) as { mime: string | null } | undefined)?.mime ?? "audio/webm";
    return { mime: actualMime(data, mime), data };
  }

  sha256(id: number, slices: number): string {
    return createHash("sha256").update(this.bytes(id, 0, slices)).digest("hex");
  }

  /** Recordings from before hashes were kept get theirs, a few at a time, so their audio is recognised. Returns how many. */
  fillHashes(limit: number): number {
    const rows = this.db
      .prepare("SELECT id FROM clips WHERE sha256 IS NULL AND saved_at IS NOT NULL AND EXISTS (SELECT 1 FROM clip_audio a WHERE a.clip_id = clips.id) ORDER BY id DESC LIMIT ?")
      .all(limit) as { id: number }[];
    const fill = this.db.prepare("UPDATE clips SET sha256 = ? WHERE id = ?");
    for (const { id } of rows) fill.run(this.sha256(id, this.through(id)), id);
    return rows.length;
  }

  /**
   * The whole recording is here. The device drops its copy on this answer, so this commit (and with it
   * every slice before it) is flushed to the disk; ordinary commits only survive a crash of the process.
   */
  markSaved(id: number, sha256: string | null, now: number): void {
    const usual = this.db.pragma("synchronous", { simple: true }) as number;
    this.db.pragma("synchronous = FULL");
    try {
      this.db.prepare("UPDATE clips SET sha256 = ?, saved_at = ? WHERE id = ?").run(sha256, now, id);
    } finally {
      this.db.pragma(`synchronous = ${usual}`);
    }
  }

  // ---- state
  end(id: number, reason: EndReason, now: number): void {
    this.db.prepare("UPDATE clips SET end_reason = ?, ended_at = ? WHERE id = ?").run(reason, now, id);
  }
  /** Audio only: no job, no retry. */
  keep(id: number, error: string | null = null): void {
    this.db.prepare("UPDATE clips SET status = 'kept', error = ?, job = NULL, next_try_at = NULL WHERE id = ?").run(error, id);
  }
  /** More audio arrived for a recording that looked over. */
  reopen(id: number): void {
    this.db.prepare("UPDATE clips SET status = 'recording', error = NULL, note = NULL, job = NULL, end_reason = NULL, ended_at = NULL, next_try_at = NULL WHERE id = ?").run(id);
  }
  setLiveJob(id: number, job: string): void {
    this.db.prepare("UPDATE clips SET job = ? WHERE id = ?").run(job, id);
  }
  startJob(id: number, job: string, now: number): void {
    this.db.prepare("UPDATE clips SET status = 'transcribing', job = ?, job_at = ?, next_try_at = NULL, error = NULL WHERE id = ?").run(job, now, id);
  }
  resetTries(id: number): void {
    this.db.prepare("UPDATE clips SET tries = 0 WHERE id = ?").run(id);
  }
  countTry(id: number): void {
    this.db.prepare("UPDATE clips SET tries = tries + 1 WHERE id = ?").run(id);
  }

  /** A job answered: keep this engine's text and show it. */
  completeJob(id: number, text: EngineText): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO clip_texts (clip_id, engine, at, model, language, duration_ms, raw_text, text, translated, polished, asr_ms, polish_ms, note)
           VALUES (@id, @engine, @at, @model, @language, @durationMs, @rawText, @text, @translated, @polished, @asrMs, @polishMs, @note)
           ON CONFLICT (clip_id, engine) DO UPDATE SET at = excluded.at, model = excluded.model, language = excluded.language, duration_ms = excluded.duration_ms,
             raw_text = excluded.raw_text, text = excluded.text, translated = excluded.translated, polished = excluded.polished,
             asr_ms = excluded.asr_ms, polish_ms = excluded.polish_ms, note = excluded.note`,
        )
        .run({ ...text, id, translated: text.translated ? 1 : 0, polished: text.polished ? 1 : 0 });
      this.show(id, text);
      this.db.prepare("UPDATE clips SET attempts = attempts + 1, tries = 0 WHERE id = ?").run(id);
    })();
  }

  /** The text of one engine becomes the recording's text; false when that engine has none. */
  showEngine(id: number, engine: EngineName): boolean {
    const row = this.db.prepare("SELECT * FROM clip_texts WHERE clip_id = ? AND engine = ?").get(id, engine) as TextDbRow | undefined;
    if (row === undefined) return false;
    this.show(id, {
      engine: row.engine,
      at: row.at,
      model: row.model,
      language: row.language,
      durationMs: row.duration_ms,
      rawText: row.raw_text,
      text: row.text,
      translated: row.translated === 1,
      polished: row.polished === 1,
      asrMs: row.asr_ms,
      polishMs: row.polish_ms,
      note: row.note,
    });
    return true;
  }

  private show(id: number, t: EngineText): void {
    this.db
      .prepare(
        `UPDATE clips SET language = @language, duration_ms = @durationMs, raw_text = @rawText, text = @text, raw_words = @rawWords, words = @words, fixes = @fixes, fillers = @fillers,
           translated = @translated, polished = @polished, asr_ms = @asrMs, polish_ms = @polishMs, engine = @engine, model = @model, note = @note,
           status = 'done', error = NULL, job = NULL, next_try_at = NULL, category = NULL
         WHERE id = @id`,
      )
      .run({
        id,
        language: t.language,
        durationMs: t.durationMs,
        rawText: t.rawText,
        text: t.text,
        rawWords: countWords(t.rawText),
        words: countWords(t.text),
        // A translation rewrites every word; only same-language polishing counts as fixes.
        fixes: t.translated ? 0 : wordEdits(t.rawText, t.text),
        fillers: fillerCount(t.rawText),
        translated: t.translated ? 1 : 0,
        polished: t.polished ? 1 : 0,
        asrMs: t.asrMs,
        polishMs: t.polishMs,
        engine: t.engine,
        model: t.model,
        note: t.note,
      });
  }

  /** A job failed. A recording that already has a text keeps showing it; the audio stays either way. */
  failJob(id: number, error: string, nextTryAt: number | null): void {
    this.db
      .prepare(
        `UPDATE clips SET status = CASE WHEN EXISTS (SELECT 1 FROM clip_texts t WHERE t.clip_id = clips.id) THEN 'done' ELSE 'failed' END,
           error = ?, next_try_at = ?, job = NULL, attempts = attempts + 1, tries = tries + 1 WHERE id = ?`,
      )
      .run(error, nextTryAt, id);
  }

  // ---- what needs attention
  /** Still open, but nothing has arrived since `before`. */
  idle(before: number): ClipRow[] {
    return this.many("c.status = 'recording' AND COALESCE(c.last_chunk_at, c.at) < ?", before);
  }
  dueRetries(now: number, limit: number): ClipRow[] {
    return this.many("c.status = 'failed' AND c.next_try_at <= ? ORDER BY c.next_try_at ASC LIMIT ?", now, limit);
  }
  transcribing(): ClipRow[] {
    return this.many("c.status = 'transcribing'");
  }

  // ---- delivery: a text the device never got to use is offered again
  markDelivered(id: number, now: number): void {
    this.db.prepare("UPDATE clips SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL").run(now, id);
  }
  /**
   * Texts nobody has used, recorded after `since`. One that a page asked for must have been ready since before
   * `readyBefore`: that page is about to use it. An interrupted recording has no page left to wait for.
   */
  undelivered(since: number, readyBefore: number, limit: number): ClipRow[] {
    return this.many(
      `c.delivered_at IS NULL AND c.status = 'done' AND c.text <> '' AND c.surface IN ('composer', 'field') AND c.at >= ?
        AND (c.end_reason = 'interrupted' OR EXISTS (SELECT 1 FROM clip_texts t WHERE t.clip_id = c.id AND t.at <= ?)) ORDER BY c.at DESC LIMIT ?`,
      since,
      readyBefore,
      limit,
    );
  }
  /** Cut off by a crash or a closed tab, with the text on its way or to be tried for again. */
  unfinished(since: number, limit: number): ClipRow[] {
    return this.many(
      `c.delivered_at IS NULL AND c.end_reason = 'interrupted' AND c.surface IN ('composer', 'field') AND c.at >= ?
        AND (c.status = 'transcribing' OR c.next_try_at IS NOT NULL) ORDER BY c.at DESC LIMIT ?`,
      since,
      limit,
    );
  }

  // ---- list
  /** Newest first; `before` pages by `at`; `query` matches the text (case-insensitive). */
  history(o: { before: number | null; limit: number; query: string | null }): ClipRow[] {
    const filters = ["1 = 1"];
    const params: (number | string)[] = [];
    if (o.before !== null) {
      filters.push("c.at < ?");
      params.push(o.before);
    }
    if (o.query !== null && o.query.trim() !== "") {
      filters.push("(c.text LIKE ? ESCAPE '\\' OR c.raw_text LIKE ? ESCAPE '\\')");
      const like = `%${o.query.trim().replace(/[%_\\]/gu, (m) => `\\${m}`)}%`;
      params.push(like, like);
    }
    return this.many(`${filters.join(" AND ")} ORDER BY c.at DESC LIMIT ?`, ...params, o.limit);
  }

  // ---- retention
  /** Drop the audio of recordings from before `before` that are complete and have a text nothing is wrong with. */
  purgeAudio(before: number): number {
    return this.db
      .prepare("DELETE FROM clip_audio WHERE clip_id IN (SELECT id FROM clips WHERE at < ? AND status = 'done' AND saved_at IS NOT NULL AND text <> '' AND note IS NULL)")
      .run(before).changes;
  }
  /** Recordings that were thrown away (or never sent any audio) before `before`. */
  expired(before: number): ClipRow[] {
    return this.many("c.status = 'kept' AND c.ended_at < ?", before);
  }
  /** Everything the user can clear: not what is still being recorded, uploaded or transcribed. */
  clearFinished(): void {
    this.db.transaction(() => {
      const finished = "SELECT id FROM clips WHERE status IN ('done', 'failed', 'kept') AND saved_at IS NOT NULL";
      this.db.exec(`DELETE FROM clip_audio WHERE clip_id IN (${finished}); DELETE FROM clip_texts WHERE clip_id IN (${finished}); DELETE FROM clips WHERE id IN (${finished}); DELETE FROM profile;`);
    })();
  }
}
