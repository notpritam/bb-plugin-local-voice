// Host-side runtime for recording sessions: real ffmpeg, ElevenLabs, local
// Whisper and Claude formatter deps wired into RealtimeSession (live
// recordings) and WholeSession (complete ones, and the fallback), plus the
// registry of sessions in flight.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FormatFn } from "./engine.js";
import { transcribeLocally, type LocalModel } from "./local-whisper.js";
import { RealtimeSession, type RealtimeDeps, type Session } from "./realtime.js";
import { withRetry } from "./retry.js";
import { EngineError, scribeRequest } from "./scribe.js";
import { PCM_BYTES_PER_MS, RecordingSession, type SessionResult } from "./stream.js";
import { runCommand, type Runner } from "./transcribe.js";
import { wavPcm } from "./whisper.js";
import { WholeSession, type EngineName, type WholeDeps } from "./whole.js";

export const DECODE_CEILING_MS = 60_000;
/** A session nobody has touched for this long is abandoned (the browser went away). */
export const SESSION_IDLE_MS = 10 * 60_000;

/** Decode any container ffmpeg understands (even a truncated one) to 16 kHz mono s16le. */
export function decodeWithFfmpeg(file: string, signal: AbortSignal, timeoutMs = DECODE_CEILING_MS): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", ["-nostdin", "-loglevel", "error", "-i", file, "-f", "s16le", "-ac", "1", "-ar", "16000", "pipe:1"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Buffer[] = [];
    let stderr = "";
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const kill = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    };
    const onAbort = () => {
      kill();
      finish(() => reject(Object.assign(new Error("decode aborted"), { name: "AbortError" })));
    };
    const timer = setTimeout(() => {
      kill();
      finish(() => reject(new Error("ffmpeg did not finish in time")));
    }, timeoutMs);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish(() => reject(error.code === "ENOENT" ? new Error("ffmpeg is not installed on this host (not found on PATH).") : error));
    });
    child.on("close", (code) => {
      // A truncated container makes ffmpeg complain but still decode what it could.
      const pcm = Buffer.concat(out);
      if (code === 0 || pcm.length > 0) finish(() => resolve(pcm));
      else finish(() => reject(new Error(`ffmpeg failed: ${stderr.trim().split("\n").pop() ?? `exit code ${code}`}`)));
    });
  });
}

/** Decode through a file: an m4a that keeps its index at the end cannot be read from a pipe. */
export async function decodeWholeFile(bytes: Buffer, signal: AbortSignal, tempRoot: string): Promise<Buffer> {
  await mkdir(tempRoot, { recursive: true });
  const dir = await mkdtemp(path.join(tempRoot, "bb-audio-"));
  try {
    const file = path.join(dir, "audio");
    await writeFile(file, bytes, { mode: 0o600 });
    // A long recording decodes far faster than it plays; the ceiling only stops a hung process.
    return await decodeWithFfmpeg(file, signal, DECODE_CEILING_MS + bytes.length / 1000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface RecordingConfig {
  /** ElevenLabs model id (scribe_v2). */
  sttModel: string;
  apiKey: string | null;
  polish: boolean;
  translate: boolean;
  /** The formatter; null = keep the engine's text. */
  format: FormatFn | null;
  /** Which engines may answer, in order. */
  engines: readonly EngineName[];
  whisper: { model: LocalModel | null; threads: number };
  tempRoot: string;
}

export interface SessionOptions {
  /** Slices arrive while the user talks, vs. a recording that is already complete. */
  live: boolean;
  onStage?: WholeDeps["onStage"];
  fetchImpl?: typeof fetch;
  decode?: (bytes: Buffer, signal: AbortSignal) => Promise<Buffer>;
  run?: Runner;
  retryDelaysMs?: readonly number[];
}

/** Pauses before the second and third try at ElevenLabs. */
const SCRIBE_RETRY_MS = [600, 2000] as const;
/** One request covers at most ~12 s of speech; an answer that takes longer than this is not coming. */
const SCRIBE_REQUEST_MS = 20_000;
/** All of ElevenLabs' tries together, before Whisper takes over. */
const scribeStepMs = (durationMs: number) => 45_000 + durationMs / 3;

/** A live recording streams to Scribe v2 Realtime; a complete one, and any realtime trouble, takes the engines in order. */
export function createSession(config: RecordingConfig, o: SessionOptions): Session {
  const format = config.format;
  const polish: RealtimeDeps["polish"] = config.polish && format !== null ? (text, translate, signal) => format(text, translate, signal) : null;
  const whole = () => wholeSession(config, polish, o);
  if (!o.live || config.apiKey === null || config.engines[0] !== "scribe") return whole();
  return new RealtimeSession({ apiKey: config.apiKey, polish, translate: config.translate, fallback: whole });
}

function wholeSession(config: RecordingConfig, polish: RealtimeDeps["polish"], o: SessionOptions): WholeSession {
  return new WholeSession({
    engines: config.engines,
    decode: o.decode ?? ((bytes, signal) => decodeWholeFile(bytes, signal, config.tempRoot)),
    scribe: (pcm, signal) => scribeWhole(config, polish, o, pcm, signal),
    whisper: (pcm, signal) => transcribeLocally(pcm, { model: config.whisper.model, threads: config.whisper.threads, tempRoot: config.tempRoot, run: o.run ?? runCommand, signal }),
    whisperModel: config.whisper.model === null ? "whisper" : `whisper-${config.whisper.model.name}`,
    polish,
    translate: config.translate,
    ...(o.onStage === undefined ? {} : { onStage: o.onStage }),
  });
}

/** ElevenLabs over a complete recording: cut at pauses, a few requests at a time, each retried on its own. */
async function scribeWhole(config: RecordingConfig, polish: RealtimeDeps["polish"], o: SessionOptions, pcm: Buffer, signal: AbortSignal): Promise<SessionResult> {
  const fetchOpt = o.fetchImpl === undefined ? {} : { fetchImpl: o.fetchImpl };
  const session = new RecordingSession({
    decode: async () => pcm,
    // Scribe takes no prompt, so the previous chunk's text (context) goes unused and chunks never wait on each other.
    asr: (wav, chunkSignal) =>
      withRetry(() => scribeRequest({ pcm: wavPcm(wav), apiKey: config.apiKey, model: config.sttModel, signal: chunkSignal, budgetMs: SCRIBE_REQUEST_MS, ...fetchOpt }), {
        delaysMs: o.retryDelaysMs ?? SCRIBE_RETRY_MS,
        retryable: (error) => error instanceof EngineError && error.retryable,
        signal: chunkSignal,
      }),
    polish,
    translate: config.translate,
    // Arranging a message needs all of it: one formatter pass over the joined text at finish.
    polishMode: "whole",
    contextWaitMs: 0,
  });
  const stop = () => session.cancel();
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, scribeStepMs(pcm.length / PCM_BYTES_PER_MS));
  try {
    session.append(pcm);
    const result = await session.finish();
    return !result.ok && result.code === "cancelled" && !signal.aborted ? { ok: false, code: "asr_failed", message: "ElevenLabs did not answer in time." } : result;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
}

export interface SessionEntry {
  id: string;
  mime: string;
  model: string;
  session: Session;
  startedAt: number;
  /** Keeps the host worker alive while the session is open. */
  lease: { dispose(): Promise<void> } | null;
  /** Set once finish() has been requested; the outcome is emitted as a signal. */
  finishing: boolean;
}

export class SessionRegistry {
  private readonly entries = new Map<string, SessionEntry>();

  start(entry: Omit<SessionEntry, "finishing">): SessionEntry {
    const replaced = this.entries.get(entry.id);
    replaced?.session.cancel();
    void replaced?.lease?.dispose().catch(() => {});
    const full = { ...entry, finishing: false };
    this.entries.set(entry.id, full);
    return full;
  }
  get(id: string): SessionEntry | null {
    return this.entries.get(id) ?? null;
  }
  /** Drop a session; `only` spares one that has since taken over the same id. */
  delete(id: string, only?: SessionEntry): void {
    if (only === undefined || this.entries.get(id) === only) this.entries.delete(id);
  }
  get size(): number {
    return this.entries.size;
  }
  get ids(): string[] {
    return [...this.entries.keys()];
  }
  /** Cancel and drop sessions idle longer than `idleMs`; returns their ids. */
  sweep(now: number, idleMs = SESSION_IDLE_MS): string[] {
    const dropped: string[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.finishing || now - entry.session.lastActivityAt < idleMs) continue;
      entry.session.cancel();
      void entry.lease?.dispose().catch(() => {});
      this.entries.delete(id);
      dropped.push(id);
    }
    return dropped;
  }
  cancelAll(): void {
    for (const entry of this.entries.values()) entry.session.cancel();
    this.entries.clear();
  }
}

export type { Session, SessionResult };
