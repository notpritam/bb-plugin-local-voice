// The server half of a recording: numbered slices go into SQLite as they
// arrive, and only then is anything transcribed. The device keeps its copy
// until `rec_close` says the whole recording is here, checked by its hash.
import { createHash, randomUUID } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { RecSignal, RecStage } from "../contract.js";
import type { EngineName } from "../whole.js";
import { registerAudioRoute } from "./audio-route.js";
import { dayOf, type Surface } from "./clip.js";
import { TranscriptionJobs, outcomeOf, type JobHost } from "./jobs.js";
import type { ClipRow, EndReason, RecordingStore } from "./recording-store.js";
import { recordingRpcContract, type ClipRowDto, type RecCloseDto, type RecResultDto, type RefusalDto, type TranscriptionMode } from "./rpc.js";

/** Longest a call waits for a text before answering `pending`. */
export const RESULT_WAIT_MS = 25_000;
/** A recording nothing has arrived for since this long lost its device; what is here gets transcribed. */
export const IDLE_MS = 3 * 60_000;
/** A recording the user threw away is kept this long, in case it was a slip. */
export const DISCARDED_DAYS = 7;
/** A text the page never got is offered in the composer for this long. */
const OFFER_MS = 24 * 3_600_000;
/** …but not in the seconds in which the page that asked for it is still picking it up. */
const OFFER_AFTER_MS = 8000;
/** The most the composer is told about at once. */
const OFFERS = 5;
const TICK_MS = 15_000;
const DAY_MS = 86_400_000;
/** A whole file is stored in pieces of this size. */
const PIECE_BYTES = 256 * 1024;
/** An older page that throws away a recording this short never meant to make one. */
const SLIP_MS = 1500;

export interface RecordingDeps {
  bb: Pick<BbPluginApi, "rpc" | "http" | "realtime" | "log" | "background">;
  store: RecordingStore;
  host: JobHost;
  /** The ElevenLabs model recorded on a new clip. */
  sttModel: () => Promise<string>;
  mode: () => Promise<TranscriptionMode>;
  setMode: (mode: TranscriptionMode) => Promise<void>;
  /** This machine's name, for the page ("Whisper on the server"). */
  serverName: string;
  /** Why Claude did not clean up the last text. */
  cleanUpProblem: () => Promise<string | null>;
  retentionDays: () => Promise<number>;
  now?: () => number;
}

export interface Recordings {
  onRecSignal: (payload: RecSignal) => void;
  onRecStage: (payload: RecStage) => void;
  /** Close what lost its device, start due retries, restart lost jobs. */
  tick: () => Promise<void>;
  purge: () => Promise<void>;
  /** A complete file from bb itself: saved first, then transcribed. */
  transcribeFile: (file: { data: Buffer; mime: string; surface: Surface }, signal: AbortSignal) => Promise<string>;
  /** Transcribe a kept recording again. */
  transcribe: (id: number, engine: "auto" | EngineName, fresh: boolean) => Promise<{ ok: true } | RefusalDto>;
  wait: (id: number, ms: number) => Promise<RecResultDto>;
  /** The plugin is reloading. */
  close: () => void;
}

const enginesFor = (mode: TranscriptionMode): EngineName[] => (mode === "whisper" ? ["whisper"] : ["scribe", "whisper"]);

function refuse(code: RefusalDto["code"], message: string): RefusalDto {
  return { ok: false, code, message };
}

export function registerRecordings(deps: RecordingDeps): Recordings {
  const { bb, store } = deps;
  const now = deps.now ?? (() => Date.now());

  function changed(clip: ClipRow): void {
    bb.realtime.publish("voice-history", { id: clip.id, status: clip.status });
    if (clip.status === "done") bb.realtime.publish("voice-clip", { words: clip.words, day: clip.day });
  }
  const jobs = new TranscriptionJobs({ store, host: deps.host, engines: async () => enginesFor(await deps.mode()), changed, log: bb.log, now });

  async function open(r: { uid: string; surface: Surface; mime: string; at: number; live: boolean; delivered: boolean }): Promise<ClipRow> {
    const model = await deps.sttModel();
    const existing = store.clipByUid(r.uid);
    if (existing !== null) return existing;
    // A device clock that runs ahead must not put a recording in the future.
    const at = Math.min(r.at, now());
    const id = store.create({ uid: r.uid, at, day: dayOf(at), surface: r.surface, mime: r.mime, model, now: now(), delivered: r.delivered });
    const clip = store.clip(id)!;
    changed(clip);
    if (r.live) await jobs.startLive(clip);
    return clip;
  }

  /** Slices into the database, then on to the live job. A recording that looked over picks up again. */
  function addSlices(clip: ClipRow, first: number, slices: readonly Buffer[]): number {
    const added = store.put(clip.id, first, slices, now());
    if (added > 0 && clip.status !== "recording" && clip.savedAt === null) {
      jobs.stop(clip);
      store.reopen(clip.id);
      changed(store.clip(clip.id)!);
    }
    jobs.forward(clip.id);
    return store.through(clip.id);
  }

  async function end(id: number, reason: EndReason): Promise<void> {
    const clip = store.clip(id);
    if (clip === null) return;
    if (clip.status === "recording") {
      store.end(id, reason, now());
      if (reason === "cancelled") {
        jobs.stop(clip);
        store.keep(id);
        changed(store.clip(id)!);
      } else await jobs.finish(id);
    } else if (reason !== "cancelled" && clip.status === "kept") {
      // Thrown away a moment ago, wanted after all.
      store.end(id, reason, now());
      await jobs.run(id);
    } else if (clip.endReason === "interrupted") store.end(id, reason, now());
  }

  async function transcribe(id: number, engine: "auto" | EngineName, fresh: boolean): Promise<{ ok: true } | RefusalDto> {
    const clip = store.clip(id);
    if (clip === null) return refuse("unknown", "That recording is gone.");
    if (clip.status === "recording") return refuse("busy", "That recording is still arriving.");
    if (engine !== "auto" && !fresh && clip.engines.includes(engine)) {
      jobs.stop(clip);
      store.showEngine(id, engine);
      changed(store.clip(id)!);
      return { ok: true };
    }
    if (clip.audioBytes === 0) return refuse("failed", "No audio was kept for this recording.");
    store.resetTries(id);
    await jobs.run(id, engine === "auto" ? undefined : [engine]);
    return { ok: true };
  }

  function forget(clip: ClipRow): void {
    jobs.stop(clip);
    store.delete(clip.id);
    jobs.release(clip.id);
    bb.realtime.publish("voice-history", { id: clip.id, status: "deleted" });
    bb.realtime.publish("voice-clip", { words: 0, day: clip.day });
  }

  async function saveFile(uid: string, file: { data: Buffer; mime: string; surface: Surface }, delivered: boolean): Promise<ClipRow> {
    const clip = await open({ uid, surface: file.surface, mime: file.mime, at: now(), live: false, delivered });
    const pieces: Buffer[] = [];
    for (let at = 0; at < file.data.length; at += PIECE_BYTES) pieces.push(file.data.subarray(at, at + PIECE_BYTES));
    store.put(clip.id, 0, pieces, now());
    store.markSaved(clip.id, createHash("sha256").update(file.data).digest("hex"), now());
    store.end(clip.id, "stopped", now());
    return store.clip(clip.id)!;
  }

  function dto(c: ClipRow): ClipRowDto {
    return {
      id: c.id, uid: c.uid, at: c.at, day: c.day, surface: c.surface, language: c.language, durationMs: c.durationMs, text: c.text === "" ? c.rawText : c.text, words: c.words,
      translated: c.translated, engine: c.engine, engines: c.engines, status: c.status, error: c.error, note: c.note, stage: jobs.stageOf(c),
      endReason: c.endReason, saved: c.savedAt !== null, nextTryAt: c.nextTryAt, audioBytes: c.audioBytes,
    };
  }

  /** A full disk is worth its own answer: the device then keeps its copy and says why it waits. */
  function refusalFor(error: unknown): RefusalDto {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "SQLITE_FULL" || code === "ENOSPC") return refuse("storage_full", `${deps.serverName}'s disk is full.`);
    return refuse("failed", error instanceof Error ? error.message : String(error));
  }
  const decode = (data: readonly string[]) => data.map((slice) => Buffer.from(slice, "base64"));
  /** What goes wrong with the database reaches the device as an answer, so it keeps its copy. */
  async function answer<T>(work: () => Promise<T>): Promise<T | RefusalDto> {
    try {
      return await work();
    } catch (error) {
      const refusal = refusalFor(error);
      bb.log.warn(`recording not stored: ${refusal.message}`);
      return refusal;
    }
  }

  bb.rpc.register(recordingRpcContract, {
    rec_open: ({ uid, surface, mime, startedAt, live }) =>
      answer(async () => {
        const clip = await open({ uid, surface, mime, at: startedAt, live, delivered: false });
        return { ok: true as const, id: clip.id, through: store.through(clip.id), saved: clip.savedAt !== null };
      }),
    rec_put: ({ uid, seq, data }) =>
      answer(async () => {
        const clip = store.clipByUid(uid);
        if (clip === null) return refuse("unknown", "No recording with that id.");
        if (clip.savedAt !== null) return { ok: true as const, through: store.through(clip.id) };
        return { ok: true as const, through: addSlices(clip, seq, decode(data)) };
      }),
    rec_close: ({ uid, seq, data, slices, sha256, reason, wait }) =>
      answer<RecCloseDto>(async () => {
        const started = Date.now();
        const clip = store.clipByUid(uid);
        if (clip === null) return refuse("unknown", "No recording with that id.");
        if (clip.savedAt === null) {
          const through = addSlices(clip, seq, decode(data));
          if (through < slices) return { ok: true, saved: false, through };
          if (store.sha256(clip.id, slices) !== sha256) return refuse("mismatch", "The audio here differs from the device's copy.");
          store.markSaved(clip.id, sha256, now());
        }
        await end(clip.id, reason);
        const result = wait ? await jobs.wait(clip.id, RESULT_WAIT_MS - (Date.now() - started)) : null;
        return { ok: true, saved: true, id: clip.id, result };
      }),
    rec_drop: ({ uid }) =>
      answer(async () => {
        const clip = store.clipByUid(uid);
        if (clip !== null && clip.savedAt === null) forget(clip);
        return { ok: true as const };
      }),
    rec_find: async ({ sha256 }) => {
      const clip = store.clipBySha(sha256);
      return { clip: clip === null ? null : { id: clip.id, uid: clip.uid } };
    },
    rec_seen: async ({ id }) => {
      store.markDelivered(id, now());
      bb.realtime.publish("voice-history", { id, status: "seen" });
      return { ok: true as const };
    },
    rec_offers: async () => ({
      offers: store.undelivered(now() - OFFER_MS, now() - OFFER_AFTER_MS, OFFERS).map((c) => ({ id: c.id, uid: c.uid ?? "", at: c.at, durationMs: c.durationMs, text: c.text })),
      making: store.unfinished(now() - OFFER_MS, OFFERS).map((c) => ({ id: c.id, uid: c.uid ?? "", at: c.at, nextTryAt: c.nextTryAt })),
    }),
    clip_wait: ({ id }) => jobs.wait(id, RESULT_WAIT_MS),
    clip_transcribe: ({ id, engine, fresh }) => answer(() => transcribe(id, engine, fresh)),
    clip_delete: ({ id }) =>
      answer(async () => {
        const clip = store.clip(id);
        if (clip !== null) forget(clip);
        return { ok: true as const };
      }),
    history_list: async ({ before, limit, query }) => {
      const rows = store.history({ before, limit: limit + 1, query });
      return { clips: rows.slice(0, limit).map(dto), hasMore: rows.length > limit };
    },
    voice_status: async () => ({ server: deps.serverName, mode: await deps.mode(), cleanUpProblem: await deps.cleanUpProblem() }),
    voice_mode: async ({ mode }) => {
      await deps.setMode(mode);
      return { mode };
    },

    // ---- a page from before 1.5, until it reloads
    rec_start: async ({ uid, surface, mime }) => {
      if (store.clipByUid(uid) !== null) return { ok: false as const, message: "That recording id is already in use." };
      const clip = await open({ uid, surface, mime, at: now(), live: true, delivered: true });
      return { ok: true as const, id: clip.id };
    },
    rec_append: async ({ uid, seq, data }) => {
      const clip = store.clipByUid(uid);
      if (clip === null || clip.savedAt !== null) return { ok: false as const, message: "No recording in progress with that id." };
      addSlices(clip, seq, decode([data]));
      return { ok: true as const };
    },
    rec_finish: async ({ uid, appends, tail, wait }) => {
      const started = Date.now();
      const clip = store.clipByUid(uid);
      if (clip === null) return { ok: false as const, message: "No recording with that id." };
      if (clip.savedAt === null) {
        // Appends sent just before Stop may still be on their way; the tail goes in after them.
        while (appends !== undefined && store.through(clip.id) < appends && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 50));
        if (tail !== undefined && tail !== "") addSlices(clip, Math.max(appends ?? 0, store.through(clip.id)), decode([tail]));
        store.markSaved(clip.id, null, now());
        await end(clip.id, "stopped");
      }
      if (wait !== true) return { ok: true as const };
      return { ok: true as const, result: await jobs.wait(clip.id, RESULT_WAIT_MS - (Date.now() - started)) };
    },
    rec_cancel: async ({ uid }) => {
      const clip = store.clipByUid(uid);
      if (clip === null || clip.savedAt !== null) return { ok: true as const };
      if (now() - clip.at < SLIP_MS) forget(clip);
      else {
        store.markSaved(clip.id, null, now());
        await end(clip.id, "cancelled");
      }
      return { ok: true as const };
    },
    rec_result: async ({ uid }) => {
      const clip = store.clipByUid(uid);
      return clip === null ? outcomeOf(null)! : jobs.wait(clip.id, RESULT_WAIT_MS);
    },
    rec_transcribe: async ({ uid, surface, mime, data }) => {
      if (store.clipByUid(uid) !== null) return { ok: false as const, message: "That recording id is already in use." };
      const clip = await saveFile(uid, { data: Buffer.from(data, "base64"), mime, surface }, true);
      await jobs.run(clip.id);
      return { ok: true as const, id: clip.id };
    },
    clip_retry: async ({ id }) => {
      const result = await transcribe(id, "auto", true);
      return result.ok ? result : { ok: false as const, message: result.message };
    },
  });

  registerAudioRoute(bb, store);

  async function transcribeFile(file: { data: Buffer; mime: string; surface: Surface }, signal: AbortSignal): Promise<string> {
    const known = store.clipBySha(createHash("sha256").update(file.data).digest("hex"));
    const clip = known ?? (await saveFile(`file-${randomUUID()}`, file, false));
    if (clip.status !== "done" && clip.status !== "transcribing") await jobs.run(clip.id);
    while (!signal.aborted) {
      const result = await Promise.race([jobs.wait(clip.id, RESULT_WAIT_MS), new Promise<null>((resolve) => signal.addEventListener("abort", () => resolve(null), { once: true }))]);
      if (result === null) break;
      if (result.status === "failed") throw new Error(`Recording saved. ${result.message}`);
      if (result.status === "done") {
        store.markDelivered(clip.id, now());
        return result.text;
      }
    }
    throw new Error("Recording saved. The text is still being made; it will be in Recordings.");
  }

  async function sweepIdle(): Promise<void> {
    for (const clip of store.idle(now() - IDLE_MS)) {
      store.end(clip.id, "interrupted", clip.lastChunkAt ?? clip.at);
      if (clip.audioBytes > 0) await jobs.run(clip.id);
      else {
        jobs.stop(clip);
        store.keep(clip.id, "Nothing has arrived yet. It uploads when that device is back.");
        changed(store.clip(clip.id)!);
      }
    }
  }
  let closed = false;
  function close(): void {
    closed = true;
    jobs.close();
  }
  let ticking = false;
  async function tick(): Promise<void> {
    if (ticking || closed) return;
    ticking = true;
    try {
      await sweepIdle();
      await jobs.tick();
    } catch (error) {
      if (!closed) bb.log.warn(`recordings check failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      ticking = false;
    }
  }

  async function purge(): Promise<void> {
    for (const clip of store.expired(now() - DISCARDED_DAYS * DAY_MS)) forget(clip);
    const days = await deps.retentionDays();
    if (days <= 0) return;
    const dropped = store.purgeAudio(now() - days * DAY_MS);
    if (dropped > 0) bb.log.info(`dropped the audio of recordings older than ${days} days (${dropped} slices)`);
  }

  bb.background.service("recordings", {
    async start(signal) {
      const rest = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(done, ms);
          function done() {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          }
          signal.addEventListener("abort", done, { once: true });
        });
      while (!signal.aborted && !closed && store.fillHashes(10) > 0) await rest(20);
      while (!signal.aborted) {
        await tick();
        await rest(TICK_MS);
      }
    },
  });
  bb.background.schedule("audio-retention", "17 3 * * *", purge);

  return { onRecSignal: (p) => jobs.onSignal(p), onRecStage: (p) => jobs.onStage(p), tick, purge, transcribeFile, transcribe, wait: (id, ms) => jobs.wait(id, ms), close };
}
