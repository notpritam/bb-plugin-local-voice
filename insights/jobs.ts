// Transcription jobs: a recording in, its text (or the reason there is none)
// out. The host does the work and answers with signals, so nothing here waits
// on a model. The recording itself is never at stake: a job that fails is tried
// again later, and one lost to a restart is started over from the stored audio.
import { HOST_SLICE_BYTES, type RecSignal, type RecStage } from "../contract.js";
import type { EngineName } from "../whole.js";
import type { ClipRow, RecordingStore } from "./recording-store.js";
import type { RecResultDto } from "./rpc.js";

type Ack = { ok: boolean; message?: string };
export interface JobHost {
  call(method: "recStart", input: { id: string; mime: string; model: string | null; live: boolean; engines: EngineName[] }): Promise<Ack>;
  call(method: "recAppend", input: { id: string; data: string }): Promise<Ack>;
  call(method: "recFinish" | "recCancel", input: { id: string }): Promise<Ack>;
  call(method: "recActive", input: null): Promise<{ ids: string[] }>;
}

export interface JobDeps {
  store: RecordingStore;
  host: JobHost;
  /** Which engines may answer, in order. */
  engines: () => Promise<EngineName[]>;
  /** A recording changed: tell the pages that are open. */
  changed: (clip: ClipRow) => void;
  log: { warn: (message: string) => void };
  now: () => number;
}

/** A failed transcription is tried again on its own after each of these; after that the Retry button is left. */
export const RETRY_AFTER_MS = [60_000, 5 * 60_000, 30 * 60_000, 3 * 3_600_000] as const;
/** Lost jobs restarted at once before they count as failures. */
const RESTARTS = 2;
/** Another try cannot change these. */
const FINAL = new Set(["no_words", "no_audio"]);

/** A recording that is streamed to the host while it is being made. */
interface LiveJob {
  id: string;
  /** Slices passed on so far. */
  sent: number;
  /** A host call failed: the recording is transcribed from the stored audio instead. */
  broken: boolean;
  chain: Promise<void>;
}

type Outcome = Exclude<RecResultDto, { status: "pending" }>;

export function outcomeOf(clip: ClipRow | null): Outcome | null {
  if (clip === null) return { status: "failed", id: 0, message: "That recording is gone." };
  if (clip.status === "done") return { status: "done", id: clip.id, text: clip.text, note: clip.note };
  if (clip.status === "failed") return { status: "failed", id: clip.id, message: clip.error ?? "Transcription failed." };
  if (clip.status === "kept") return { status: "failed", id: clip.id, message: "This recording was not transcribed." };
  return null;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class TranscriptionJobs {
  private readonly live = new Map<number, LiveJob>();
  private readonly waiters = new Map<number, Set<(outcome: Outcome) => void>>();
  private readonly stages = new Map<string, RecStage>();
  /** Jobs whose audio is on its way to the host. */
  private readonly sending = new Set<string>();
  /** Jobs the host did not know the last time it was asked. */
  private missing = new Set<string>();
  private counter = 0;
  /** The plugin is reloading and the database is gone. The next instance picks up from what is stored. */
  private closed = false;

  constructor(private readonly d: JobDeps) {}

  private newJob(clip: ClipRow): string {
    this.counter = (this.counter + 1) % 1296;
    return `${clip.uid ?? `clip-${clip.id}`}-${this.d.now().toString(36)}${this.counter.toString(36)}`;
  }
  private async must(call: Promise<Ack>): Promise<void> {
    const result = await call;
    if (!result.ok) throw new Error(result.message ?? "The host declined the job.");
  }
  private changed(id: number): void {
    const clip = this.d.store.clip(id);
    if (clip !== null) this.d.changed(clip);
  }

  // ---- while the user talks
  async startLive(clip: ClipRow): Promise<void> {
    const live: LiveJob = { id: this.newJob(clip), sent: 0, broken: false, chain: Promise.resolve() };
    this.live.set(clip.id, live);
    this.d.store.setLiveJob(clip.id, live.id);
    this.step(live, async () => {
      const engines = await this.d.engines();
      await this.must(this.d.host.call("recStart", { id: live.id, mime: clip.mime ?? "audio/webm", model: null, live: true, engines }));
    });
  }

  /** Pass on the slices that landed since the last time. */
  forward(clipId: number): void {
    const live = this.live.get(clipId);
    if (live === undefined) return;
    this.step(live, async () => {
      if (this.closed) return;
      const through = this.d.store.through(clipId);
      if (through <= live.sent) return;
      const data = this.d.store.bytes(clipId, live.sent, through);
      live.sent = through;
      await this.append(live.id, data);
    });
  }

  private step(live: LiveJob, work: () => Promise<void>): void {
    live.chain = live.chain.then(async () => {
      if (live.broken) return;
      try {
        await work();
      } catch (error) {
        live.broken = true;
        this.d.log.warn(`live transcription stopped, the recording goes on: ${describe(error)}`);
      }
    });
  }

  private async append(job: string, data: Buffer): Promise<void> {
    for (let at = 0; at < data.length; at += HOST_SLICE_BYTES) {
      await this.must(this.d.host.call("recAppend", { id: job, data: data.subarray(at, at + HOST_SLICE_BYTES).toString("base64") }));
    }
  }

  // ---- once the recording is over
  /** The live job answers if it heard everything; otherwise the stored audio is transcribed. */
  async finish(clipId: number): Promise<void> {
    const live = this.live.get(clipId);
    if (live === undefined) {
      await this.run(clipId);
      return;
    }
    this.forward(clipId);
    this.live.delete(clipId);
    this.d.store.startJob(clipId, live.id, this.d.now());
    this.sending.add(live.id);
    this.changed(clipId);
    this.step(live, () => this.must(this.d.host.call("recFinish", { id: live.id })));
    await live.chain;
    this.sending.delete(live.id);
    if (this.closed) return;
    if (live.broken && this.d.store.clip(clipId)?.job === live.id) await this.run(clipId);
  }

  /** Transcribe from the stored audio, replacing whatever job the recording had. */
  async run(clipId: number, only?: readonly EngineName[]): Promise<void> {
    const engines = only ?? (await this.d.engines());
    if (this.closed) return;
    const clip = this.d.store.clip(clipId);
    if (clip === null) return;
    this.stop(clip);
    const job = this.newJob(clip);
    this.d.store.startJob(clipId, job, this.d.now());
    this.sending.add(job);
    this.changed(clipId);
    void this.send(clipId, job, engines)
      .catch((error: unknown) => this.fail(job, "failed", `The transcription could not start: ${describe(error)}`))
      .finally(() => this.sending.delete(job));
  }

  private async send(clipId: number, job: string, engines: readonly EngineName[]): Promise<void> {
    const audio = this.d.store.audio(clipId);
    if (audio === null) {
      this.fail(job, "no_audio", "No audio was kept for this recording.");
      return;
    }
    await this.must(this.d.host.call("recStart", { id: job, mime: audio.mime, model: null, live: false, engines: [...engines] }));
    await this.append(job, audio.data);
    await this.must(this.d.host.call("recFinish", { id: job }));
  }

  /** Stop working on a recording (its audio stays). */
  stop(clip: ClipRow): void {
    this.live.delete(clip.id);
    if (clip.job === null) return;
    this.stages.delete(clip.job);
    void this.d.host.call("recCancel", { id: clip.job }).catch(() => undefined);
  }

  /** The plugin is reloading: let go of everything. */
  close(): void {
    this.closed = true;
    for (const live of this.live.values()) void this.d.host.call("recCancel", { id: live.id }).catch(() => undefined);
    this.live.clear();
    this.waiters.clear();
  }

  // ---- answers
  onSignal(payload: RecSignal): void {
    if (this.closed) return;
    this.stages.delete(payload.id);
    const clip = this.d.store.clipByJob(payload.id);
    if (clip === null) return; // replaced by a newer job, cancelled, or deleted
    if (clip.status === "recording") {
      // The live job ended before the recording did.
      const live = this.live.get(clip.id);
      if (live !== undefined) live.broken = true;
      return;
    }
    if (!payload.ok) {
      this.fail(payload.id, payload.code, payload.message);
      return;
    }
    this.d.store.completeJob(clip.id, {
      engine: payload.engine,
      at: this.d.now(),
      model: payload.model,
      language: payload.language,
      durationMs: payload.durationMs,
      rawText: payload.rawText,
      text: payload.text.trim(),
      translated: payload.translated,
      polished: payload.polished,
      asrMs: payload.asrMs,
      polishMs: payload.polishMs,
      note: payload.note,
    });
    this.settle(clip.id);
  }

  onStage(payload: RecStage): void {
    if (this.closed) return;
    const clip = this.d.store.clipByJob(payload.id);
    if (clip === null || clip.status !== "transcribing") return;
    this.stages.set(payload.id, payload);
    this.d.changed(clip);
  }
  stageOf(clip: ClipRow): { engine: EngineName; why: string | null } | null {
    const stage = clip.job === null ? undefined : this.stages.get(clip.job);
    return stage === undefined ? null : { engine: stage.engine, why: stage.why };
  }

  private fail(job: string, code: string, message: string): void {
    if (this.closed) return;
    const clip = this.d.store.clipByJob(job);
    if (clip === null) return;
    const delay = FINAL.has(code) || clip.engines.length > 0 ? undefined : RETRY_AFTER_MS[clip.tries];
    this.d.store.failJob(clip.id, message, delay === undefined ? null : this.d.now() + delay);
    this.settle(clip.id);
  }

  private settle(clipId: number): void {
    this.changed(clipId);
    const outcome = outcomeOf(this.d.store.clip(clipId));
    if (outcome === null) return;
    const waiting = this.waiters.get(clipId);
    this.waiters.delete(clipId);
    for (const resolve of waiting ?? []) resolve(outcome);
  }
  /** Tell whoever waits that the recording is gone or was put aside. */
  release(clipId: number): void {
    const waiting = this.waiters.get(clipId);
    this.waiters.delete(clipId);
    const outcome = outcomeOf(this.d.store.clip(clipId));
    if (outcome !== null) for (const resolve of waiting ?? []) resolve(outcome);
  }

  /** The outcome now, or as soon as it is known; `pending` after `ms`. */
  wait(clipId: number, ms: number): Promise<RecResultDto> {
    const now = outcomeOf(this.d.store.clip(clipId));
    if (now !== null) return Promise.resolve(now);
    return new Promise((resolve) => {
      const waiting = this.waiters.get(clipId) ?? new Set();
      this.waiters.set(clipId, waiting);
      const done = (outcome: Outcome) => {
        clearTimeout(timer);
        resolve(outcome);
      };
      const timer = setTimeout(() => {
        waiting.delete(done);
        resolve({ status: "pending" });
      }, Math.max(0, ms));
      waiting.add(done);
    });
  }

  // ---- every few seconds
  async tick(): Promise<void> {
    if (this.closed) return;
    for (const clip of this.d.store.dueRetries(this.d.now(), 2)) await this.run(clip.id);
    if (!this.closed) await this.recover();
  }

  /** Start over what the host no longer knows about: its worker, or bb, restarted. */
  private async recover(): Promise<void> {
    const waiting = this.d.store.transcribing().filter((clip) => clip.job === null || !this.sending.has(clip.job));
    const missing = new Set<string>();
    if (waiting.length > 0) {
      let active: Set<string>;
      try {
        active = new Set((await this.d.host.call("recActive", null)).ids);
      } catch {
        return; // the host is away; look again next time
      }
      if (this.closed) return;
      for (const { id, job } of waiting) {
        const key = job ?? `clip-${id}`;
        if (active.has(key)) continue;
        if (!this.missing.has(key)) {
          missing.add(key); // its answer may be on the way
          continue;
        }
        const clip = this.d.store.clip(id);
        if (clip === null || clip.status !== "transcribing" || clip.job !== job) continue;
        this.d.store.countTry(id);
        if (clip.tries < RESTARTS) await this.run(id);
        else if (job !== null) this.fail(job, "failed", "The transcription kept getting cut off.");
      }
    }
    this.missing = missing;
  }
}
