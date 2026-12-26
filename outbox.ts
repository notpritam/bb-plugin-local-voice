// Everything recorded on this device until the server has all of it.
//
// A recording is cut into numbered slices. Each one is stored on the device and
// sent, and sending one twice changes nothing, so every hiccup has the same
// cure: ask the server how far it got and go on from there. The device's copy goes
// only when the server has the whole recording and its hash matches.
import type { DeviceRecording, DeviceStore } from "./device-store";
import { actualMime } from "./insights/mime";
import type { RecCloseDto, RecResultDto, RefusalDto } from "./insights/rpc";
import {
  TextLater,
  TranscriptionFailed,
  WAIT_CALL_MS,
  abortError,
  callWithin,
  join,
  markSeen,
  newClipUid,
  pause,
  sha256Hex,
  textOrRetry,
  toBase64,
  waitForText,
  type Outcome,
  type RpcTransport,
  type Surface,
} from "./rec-client";

/** No slice is larger than this, whatever the recorder hands over. */
export const PIECE_BYTES = 64 * 1024;
/** What one request carries: it grows on a good line and shrinks on a bad one. */
const BATCH = { first: 64 * 1024, least: 16 * 1024, most: 512 * 1024 };
/** This little is cheaper to send again than to wait for. */
const SMALL_BYTES = 64 * 1024;
/** Raw audio that fits, as base64, in the 64 KB a browser still sends for a page that is closing. */
const FLUSH_BYTES = 45 * 1024;
/** Pauses between tries while the server cannot be reached. Coming back online cuts them short. */
const REST_MS = [500, 1000, 2000, 4000, 8000, 15_000, 30_000] as const;
/** Nothing going through for this long after Stop: the user hears that the recording is safe here. */
const PATIENCE_MS = 8000;
/** The same when the browser itself says it is offline. */
const PATIENCE_OFFLINE_MS = 2000;
/** The server holds an answer back while it transcribes. After this long, check that the line is not simply dead. */
const PROBE_AFTER_MS = 6000;
const PROBE_MS = 5000;
/** A request that was under way for this long when the page comes back is stuck. */
const STUCK_MS = 4000;
/** bb's composer refuses anything shorter: a slip of the finger. */
const SHORTEST_MS = 1000;
/** A finished recording can still be asked for this long. */
const REMEMBER_MS = 5 * 60_000;
/** Look again for recordings left behind by a page that is gone. */
const SWEEP_MS = 60_000;
/** How many of those go up at the same time. */
const RESUME_AT_ONCE = 3;
/** The browser's storage answers in milliseconds or, on a bad day on an iPhone, never: do not let it hold up the user. */
const STORE_MS = 2000;

export type EndReason = "stopped" | "cancelled" | "interrupted";

/** Audio that is not on the server in full yet, for the recordings page. */
export interface DeviceItem {
  uid: string;
  remoteUid: string;
  surface: Surface;
  startedAt: number;
  bytes: number;
  sentBytes: number;
  /** `waiting`: the server cannot be reached; it goes on by itself. */
  state: "recording" | "uploading" | "waiting";
  /** What the server has against it, if it said so. */
  trouble: string | null;
  /** The user is recording it or waiting for its text right now. */
  attended: boolean;
}

interface Shared {
  rpc: RpcTransport;
  store: DeviceStore;
  now: () => number;
  online: () => boolean;
  here: string;
  batch: { bytes: number };
  changed: () => void;
}
interface RecordingInit {
  surface: Surface;
  mime: string;
  startedAt: number;
  /** The user is talking right now, as opposed to a file or an earlier recording. */
  live: boolean;
  uid?: string;
  remoteUid?: string;
}

class Superseded extends Error {}
/** The server answered, and the answer is no: its disk is full, for one. */
class Refused extends Error {}

interface Sending {
  controller: AbortController;
  at: number;
  bytes: number;
  /** Its slices can go again inside the closing call. */
  replaceable: boolean;
  superseded: boolean;
}
interface Saved {
  id: number;
  /** The outcome, if the closing call brought one. */
  result: RecResultDto | null;
}
interface Waiter {
  since: number;
  resolve: (saved: Saved) => void;
  reject: (error: Error) => void;
}

export class Recording {
  readonly uid: string;
  readonly surface: Surface;
  readonly mime: string;
  readonly startedAt: number;
  /** Resolves when nothing is left to do here: the server has it, or it was dropped. */
  readonly over: Promise<void>;
  private setOver: () => void = () => undefined;
  private readonly live: boolean;
  /** The id the server knows it by. */
  remoteUid: string;

  private readonly slices: Uint8Array<ArrayBuffer>[] = [];
  private bytes = 0;
  /** Slices on the device. */
  private kept = 0;
  private keeping: Promise<void> | null = null;
  private stale = false;
  /** Slices the server has without a gap: the next one to send. */
  private through = 0;
  private opened = false;
  private opening: Promise<unknown> = Promise.resolve();
  /** Times the server asked for all of it again. */
  private restarts = 0;
  /** Blobs handed over but not read yet; they are read one after the other, in order. */
  private unread = 0;
  private reading: Promise<void> = Promise.resolve();

  private stopAt: number | null = null;
  private reason: EndReason | null = null;
  private hash: Promise<string> | null = null;
  private saved: Saved | null = null;
  private dropped = false;
  /** Somebody asked for the text, so the closing call may as well bring it. */
  private asked = false;
  /** …and then did not want it any more: do not offer it later. */
  private unwanted = false;

  private running = false;
  private failures = 0;
  private trouble: string | null = null;
  private request: Sending | null = null;
  private wake: (() => void) | null = null;
  private readonly waiters = new Set<Waiter>();
  private claimTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly d: Shared,
    init: RecordingInit,
  ) {
    this.uid = init.uid ?? newClipUid();
    this.remoteUid = init.remoteUid ?? this.uid;
    this.surface = init.surface;
    this.mime = init.mime;
    this.startedAt = init.startedAt;
    this.live = init.live;
    this.over = new Promise((resolve) => (this.setOver = resolve));
  }

  get stoppedAt(): number | null {
    return this.stopAt;
  }
  get size(): number {
    return this.bytes;
  }
  /** Every blob handed over so far has been read. */
  get read(): Promise<void> {
    return this.reading;
  }
  get isOver(): boolean {
    return this.dropped || this.saved !== null;
  }
  get isDropped(): boolean {
    return this.dropped;
  }
  get audio(): Uint8Array<ArrayBuffer> {
    return join(this.slices);
  }

  // ---- filling it
  append(blob: Blob): void {
    if (blob.size === 0 || this.dropped) return;
    this.unread += 1;
    this.reading = this.reading.then(async () => {
      try {
        void this.add(new Uint8Array(await blob.arrayBuffer()));
      } finally {
        this.unread -= 1;
      }
      void this.run();
    });
  }

  /** Bytes straight in, cut to size. Resolves once they are on the device. */
  add(data: Uint8Array<ArrayBuffer>): Promise<void> {
    for (let at = 0; at < data.length; at += PIECE_BYTES) {
      const slice = data.slice(at, at + PIECE_BYTES);
      this.slices.push(slice);
      this.bytes += slice.length;
    }
    this.hash = null;
    this.d.changed();
    return this.keep();
  }

  /** What a page that is gone left on this device. */
  restore(slices: readonly Uint8Array<ArrayBuffer>[]): void {
    for (const slice of slices) {
      this.slices.push(slice);
      this.bytes += slice.length;
    }
    this.kept = slices.length;
    this.stopAt = this.d.now();
  }

  /** The device's copy, one write at a time: whatever piles up meanwhile goes into the next. */
  private keep(): Promise<void> {
    this.stale = true;
    this.keeping ??= (async () => {
      try {
        while (this.stale && !this.isOver) {
          this.stale = false;
          const [from, to] = [this.kept, this.slices.length];
          await this.d.store.save(this.record(), this.slices.slice(from, to).map((data, i) => ({ seq: from + i, data })));
          this.kept = to;
        }
      } catch {
        // No room, or a browser that stores nothing. It still goes up, and the next slice tries again from `kept`.
      } finally {
        this.keeping = null;
      }
    })();
    return this.keeping;
  }
  private async unkeep(): Promise<void> {
    await this.keeping;
    await this.d.store.remove(this.uid).catch(() => undefined);
  }
  private record(): DeviceRecording {
    return {
      uid: this.uid,
      remoteUid: this.remoteUid,
      surface: this.surface,
      mime: this.mime,
      startedAt: this.startedAt,
      slices: this.slices.length,
      bytes: this.bytes,
      ended: this.reason === "interrupted" ? null : this.reason,
      updatedAt: this.d.now(),
    };
  }

  // ---- ending it
  /** The recorder stopped. */
  stop(): void {
    if (this.stopAt !== null) return;
    this.stopAt = this.d.now();
    this.d.changed();
  }
  /** bb is about to ask for the text. If it has not within `ms`, the user pressed X. */
  expectClaim(ms: number, unclaimed: "keep" | "drop" = "keep"): void {
    if (this.reason !== null) return;
    clearTimeout(this.claimTimer);
    this.claimTimer = setTimeout(() => (unclaimed === "keep" ? this.discard() : this.drop()), ms);
  }

  /** The user threw it away. The server keeps it for a week all the same, unless it was only a slip. */
  discard(): void {
    this.stopAt ??= this.d.now();
    if (this.stopAt - this.startedAt < SHORTEST_MS) this.drop();
    else this.end("cancelled");
  }

  /** It is complete: send what is left and close it, without anybody waiting. */
  close(reason: EndReason = "stopped"): void {
    this.stopAt ??= this.d.now();
    this.end(reason);
  }

  /**
   * Complete, and somebody wants the text. Throws TextLater when the server stays out of reach and
   * TranscriptionFailed when there is no text; asking again after that tries again.
   */
  async finish(signal?: AbortSignal): Promise<Outcome> {
    if (this.dropped) throw new TranscriptionFailed("Nothing was recorded.", null);
    const again = this.asked;
    this.asked = true;
    this.unwanted = false;
    this.stopAt ??= this.d.now();
    // Thrown away a moment ago, wanted after all: close it again, this time to be transcribed.
    if (this.reason === "cancelled") this.saved = null;
    if (this.saved === null) this.end("stopped");
    try {
      const { id, result } = await this.whenSaved(signal);
      // An answer is good for one question: the next time things may have changed.
      this.saved = { id, result: null };
      return await (again ? textOrRetry : waitForText)(this.d.rpc, id, result, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
      this.unwanted = true;
      this.sayUnwanted();
      throw abortError();
    }
  }

  private end(reason: EndReason): void {
    clearTimeout(this.claimTimer);
    if (this.dropped) return;
    this.reason = reason;
    void this.reading.then(() => {
      if (this.isOver) return;
      if (this.slices.length === 0) {
        this.drop();
        return;
      }
      void this.keep();
      // An upload that is still on its way goes again inside the closing call, which beats waiting for it.
      const { request } = this;
      if (request?.replaceable === true && request.bytes <= SMALL_BYTES && this.leftBytes() <= this.closeBytes()) this.supersede(request);
      this.wake?.();
      void this.run();
    });
  }

  /** Forget it, here and on the server. */
  drop(): void {
    clearTimeout(this.claimTimer);
    if (this.isOver) return;
    this.dropped = true;
    this.wake?.();
    void this.unkeep().finally(() => this.setOver());
    // Not before the opening call is through, or it would leave an empty row behind.
    void this.opening.then(() => this.d.rpc.call("rec_drop", { uid: this.remoteUid })).catch(() => undefined);
    for (const waiter of [...this.waiters]) waiter.reject(new TranscriptionFailed("Nothing was recorded.", null));
    this.d.changed();
  }

  // ---- sending it
  /** Start sending; harmless when it already is. */
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (let step = this.step(); step !== null && !this.isOver; step = this.step()) {
        try {
          await step();
          this.failures = 0;
          this.trouble = null;
          this.d.changed();
        } catch (error) {
          if (this.isOver) break;
          if (error instanceof Superseded) continue;
          this.failures += 1;
          this.trouble = error instanceof Refused ? error.message : null;
          this.d.changed();
          await this.rest(REST_MS[Math.min(this.failures, REST_MS.length) - 1]!);
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** What comes next; null while there is nothing to send. */
  private step(): (() => Promise<void>) | null {
    if (!this.opened) return () => this.open();
    if (this.reason !== null && this.unread === 0 && this.leftBytes() <= this.closeBytes()) return () => this.sendClose();
    if (this.through < this.slices.length) return () => this.sendSlices();
    return null;
  }
  private leftBytes(): number {
    let sum = 0;
    for (let i = this.through; i < this.slices.length; i += 1) sum += this.slices[i]!.length;
    return sum;
  }
  /** What the closing call may carry. */
  private closeBytes(): number {
    return Math.max(SMALL_BYTES, this.d.batch.bytes);
  }

  private async open(): Promise<void> {
    const opening = this.send<{ ok: true; id: number; through: number; saved: boolean } | RefusalDto>("rec_open", {
      uid: this.remoteUid,
      surface: this.surface,
      mime: this.mime,
      startedAt: Math.round(this.startedAt),
      live: this.live && this.stopAt === null,
    });
    this.opening = opening.catch(() => undefined);
    const r = await opening;
    if (!r.ok) throw new Refused(r.message);
    this.opened = true;
    this.through = Math.min(r.through, this.slices.length);
  }

  private async sendSlices(): Promise<void> {
    const { batch } = this.d;
    const from = this.through;
    let to = from;
    let bytes = 0;
    while (to < this.slices.length && (to === from || bytes + this.slices[to]!.length <= batch.bytes)) {
      bytes += this.slices[to]!.length;
      to += 1;
    }
    const started = this.d.now();
    let r: { ok: true; through: number } | RefusalDto;
    try {
      r = await this.send("rec_put", { uid: this.remoteUid, seq: from, data: this.slices.slice(from, to).map(toBase64) }, { bytes, replaceable: true });
    } catch (error) {
      if (!(error instanceof Superseded)) batch.bytes = Math.max(BATCH.least, batch.bytes / 2);
      throw error;
    }
    if (!r.ok) {
      this.refused(r);
      return;
    }
    if (r.through <= from) throw new Error("The server did not keep the audio.");
    this.through = Math.min(r.through, this.slices.length);
    if (bytes > batch.bytes / 2 && this.d.now() - started < 1500) batch.bytes = Math.min(BATCH.most, batch.bytes * 2);
  }

  private async sendClose(): Promise<void> {
    const from = this.through;
    const slices = this.slices.length;
    const bytes = this.leftBytes();
    const data = this.slices.slice(from).map(toBase64);
    const sha256 = await (this.hash ??= sha256Hex(this.audio));
    const { reason, asked: wait } = this;
    const r = await this.send<RecCloseDto>("rec_close", { uid: this.remoteUid, seq: from, data, slices, sha256, reason, wait }, { bytes, wait });
    if (!r.ok) {
      this.refused(r);
      return;
    }
    if (!r.saved) {
      if (r.through === from && from < slices) throw new Error("The server did not keep the audio.");
      this.through = Math.min(r.through, slices);
      return;
    }
    this.through = slices;
    // Somebody asked for it while it was being closed as thrown away: go round once more.
    if (this.reason !== reason) return;
    this.saved = { id: r.id, result: r.result };
    for (const waiter of [...this.waiters]) waiter.resolve(this.saved);
    this.sayUnwanted();
    void this.unkeep().finally(() => this.setOver());
  }

  private refused(refusal: RefusalDto): void {
    const restart = refusal.code === "unknown" || refusal.code === "mismatch";
    if (!restart) throw new Refused(refusal.message);
    // What the server holds under this id is not this recording. Leave that alone and send this one under a new id.
    if (refusal.code === "mismatch") {
      this.remoteUid = newClipUid();
      void this.keep();
    }
    this.opened = false;
    this.through = 0;
    this.restarts += 1;
    if (this.restarts > 2) throw new Refused(refusal.message);
  }

  private async send<T>(method: string, input: unknown, o: { bytes?: number; replaceable?: boolean; wait?: boolean } = {}): Promise<T> {
    const bytes = o.bytes ?? 0;
    const request: Sending = { controller: new AbortController(), at: this.d.now(), bytes, replaceable: o.replaceable ?? false, superseded: false };
    this.request = request;
    if (o.wait === true) void this.probe(request);
    // A batch is sized to take a second or two, so this only runs out on a line that has gone bad.
    const limit = 10_000 + 15_000 * (bytes / this.d.batch.bytes) + (o.wait === true ? WAIT_CALL_MS : 0);
    try {
      return await callWithin<T>(this.d.rpc, method, input, limit, request.controller.signal);
    } catch (error) {
      throw request.superseded ? new Superseded() : error;
    } finally {
      this.request = null;
    }
  }
  /** A connection can die without a word. While the server is silent, ask it something small. */
  private async probe(request: Sending): Promise<void> {
    await pause(PROBE_AFTER_MS + request.bytes / 8);
    while (this.request === request) {
      try {
        await callWithin(this.d.rpc, "voice_status", null, PROBE_MS);
      } catch {
        request.controller.abort();
        return;
      }
      await pause(PROBE_AFTER_MS);
    }
  }
  /** Give up on a request without counting it as a failure: the next one carries the same. */
  private supersede(request: Sending): void {
    request.superseded = true;
    request.controller.abort();
  }

  private rest(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  // ---- what happens around it
  /** The network is back, or the page is: do not sit out a pause, or a request from before (one older than `stuckMs`). */
  poke(stuckMs: number): void {
    if (this.request !== null && this.d.now() - this.request.at >= stuckMs) this.supersede(this.request);
    this.wake?.();
    void this.run();
  }
  /** The network went away: what is on its way will not arrive. */
  lostNetwork(): void {
    this.request?.controller.abort();
  }
  /** The page may be about to go: get the last words out with a request that outlives it. */
  flush(): void {
    if (this.isOver || !this.opened) return;
    const left: Uint8Array[] = [];
    let bytes = 0;
    for (const slice of this.slices.slice(this.through)) {
      if (bytes + slice.length > FLUSH_BYTES) break;
      bytes += slice.length;
      left.push(slice);
    }
    if (left.length === 0) return;
    void this.d.rpc.call("rec_put", { uid: this.remoteUid, seq: this.through, data: left.map(toBase64) }, { keepalive: true }).catch(() => undefined);
  }

  private whenSaved(signal: AbortSignal | undefined): Promise<Saved> {
    if (this.saved !== null) return Promise.resolve(this.saved);
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
      const settle = () => {
        clearInterval(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter: Waiter = {
        since: this.d.now(),
        resolve: (saved) => {
          settle();
          resolve(saved);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      };
      const onAbort = () => waiter.reject(abortError());
      // Out of reach for long enough: stop the spinner. The upload goes on without anybody watching.
      const timer = setInterval(() => {
        const patience = this.d.online() ? PATIENCE_MS : PATIENCE_OFFLINE_MS;
        if (this.failures > 0 && this.d.now() - waiter.since >= patience) waiter.reject(new TextLater(this.whereItIs()));
      }, 250);
      this.waiters.add(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  private whereItIs(): string {
    if (this.kept < this.slices.length) return `${this.trouble ?? "No connection."} Keep bb open: this browser could not store the recording.`;
    return `Audio saved here. ${this.trouble ?? "It uploads by itself when the connection is back."}`;
  }
  private sayUnwanted(): void {
    if (this.unwanted && this.saved !== null) void markSeen(this.d.rpc, this.saved.id);
  }

  item(): DeviceItem {
    let sentBytes = 0;
    for (let i = 0; i < this.through; i += 1) sentBytes += this.slices[i]!.length;
    return {
      uid: this.uid,
      remoteUid: this.remoteUid,
      surface: this.surface,
      startedAt: this.startedAt,
      bytes: this.bytes,
      sentBytes,
      state: this.failures > 0 ? "waiting" : this.stopAt === null ? "recording" : "uploading",
      trouble: this.trouble,
      attended: this.stopAt === null || this.waiters.size > 0 || (this.claimTimer !== undefined && this.reason === null),
    };
  }
}

/**
 * Shared by every copy of the plugin in this page, so after a reload the new one still finds a
 * recording the old one is making. The number changes when `Recording` does.
 */
const REGISTRY = Symbol.for("bb-local-voice.recordings/1");
type Registry = Map<string, Recording>;
function registryOf(win: object): Registry {
  const holder = win as { [REGISTRY]?: Registry };
  return (holder[REGISTRY] ??= new Map());
}

export interface OutboxDeps {
  rpc: RpcTransport;
  store: DeviceStore;
  win: Window & typeof globalThis;
  now?: () => number;
  /** Tells a recording another tab is making from one whose page is gone. */
  locks?: LockManager | null;
}

export class Outbox {
  private readonly shared: Shared;
  private readonly registry: Registry;
  private readonly now: () => number;
  private readonly locks: LockManager | null;
  private readonly listeners = new Set<() => void>();
  /** Left on this device by earlier pages and not taken up yet. */
  private left: DeviceRecording[] = [];
  private readonly adopting = new Map<string, Promise<Recording | null>>();
  private resuming = false;
  private announcing = false;

  /** Where that is: "on this phone" / "in this browser". */
  readonly here: string;

  constructor(private readonly d: OutboxDeps) {
    this.now = d.now ?? (() => Date.now());
    this.locks = d.locks === undefined ? (d.win.navigator.locks ?? null) : d.locks;
    this.registry = registryOf(d.win);
    this.here = isPhone(d.win) ? "on this phone" : "in this browser";
    this.shared = {
      rpc: d.rpc,
      store: d.store,
      now: this.now,
      online: () => d.win.navigator.onLine !== false,
      here: this.here,
      batch: { bytes: BATCH.first },
      changed: () => this.changed(),
    };
  }

  // ---- making recordings
  /** One that starts now; `append` what the recorder hands over. */
  record(surface: Surface, mime: string): Recording {
    const recording = new Recording(this.shared, { surface, mime, startedAt: this.now(), live: true });
    this.watch(recording);
    void recording.run();
    return recording;
  }

  /** A complete file: on this device first, then on its way to the server. */
  async take(file: { data: Uint8Array<ArrayBuffer>; mime: string; surface: Surface; startedAt?: number }): Promise<Recording> {
    const recording = new Recording(this.shared, { surface: file.surface, mime: actualMime(file.data, file.mime), startedAt: file.startedAt ?? this.now(), live: false });
    this.watch(recording);
    await Promise.race([recording.add(file.data), pause(STORE_MS)]);
    recording.stop();
    return recording;
  }

  /** The text of a file: the server may have this audio already; otherwise it goes there first. */
  async transcribe(file: { data: Uint8Array<ArrayBuffer>; mime: string; surface: Surface }, signal?: AbortSignal): Promise<Outcome> {
    const id = await this.find(await sha256Hex(file.data), signal).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return null;
    });
    if (id !== null) return textOrRetry(this.d.rpc, id, null, signal);
    const recording = await this.take(file);
    this.bbHas(recording.remoteUid);
    return recording.finish(signal);
  }
  /** The recording with the audio of a file bb has, if the server has it too. */
  async find(sha256: string, signal?: AbortSignal): Promise<number | null> {
    const { clip } = await callWithin<{ clip: { id: number; uid: string | null } | null }>(this.d.rpc, "rec_find", { sha256 }, 10_000, signal);
    if (clip !== null && clip.uid !== null) this.bbHas(clip.uid);
    return clip?.id ?? null;
  }

  /** bb has the file of this recording: its composer on this device says what became of it and has a Retry button. */
  bbHas(remoteUid: string): void {
    void this.d.store.markTaken(`bb:${remoteUid}`).catch(() => undefined);
  }
  shownByBb(remoteUid: string): Promise<boolean> {
    return this.d.store.isTaken(`bb:${remoteUid}`).catch(() => false);
  }

  /** The composer's recording with exactly this many bytes, for a file bb has; also one an earlier page left on this device. */
  async claim(bytes: number): Promise<Recording | null> {
    const recording = (await this.claimHere(bytes)) ?? (await this.claimLeft(bytes));
    if (recording !== null) this.bbHas(recording.remoteUid);
    return recording;
  }
  private async claimLeft(bytes: number): Promise<Recording | null> {
    const left = await Promise.race([this.d.store.list().catch(() => []), pause(STORE_MS).then(() => [])]);
    for (const recording of left) {
      const adopted = recording.surface === "composer" && recording.bytes === bytes ? await Promise.race([this.adopt(recording), pause(STORE_MS)]) : null;
      if (adopted) return adopted;
    }
    return null;
  }
  private async claimHere(bytes: number): Promise<Recording | null> {
    const stopped = [...this.registry.values()].filter((r) => r.surface === "composer" && r.stoppedAt !== null).sort((a, b) => b.stoppedAt! - a.stoppedAt!);
    await Promise.all(stopped.map((r) => r.read));
    return stopped.find((r) => r.size === bytes && !r.isDropped) ?? null;
  }

  private watch(recording: Recording): void {
    this.registry.set(recording.uid, recording);
    void this.locks?.request(lockName(recording.uid), () => recording.over).catch(() => undefined);
    this.forgetLater(recording);
  }
  private forgetLater(recording: Recording): void {
    void recording.over.then(() => setTimeout(() => this.registry.delete(recording.uid), REMEMBER_MS));
  }

  // ---- after a crash, a closed tab or a dead network
  /** Send what earlier pages left on this device. */
  async resume(): Promise<void> {
    if (this.resuming) return;
    this.resuming = true;
    try {
      this.left = (await this.d.store.list()).filter((r) => !this.registry.has(r.uid)).sort((a, b) => b.startedAt - a.startedAt);
      if (this.left.length > 0) this.changed();
      await Promise.all(
        Array.from({ length: RESUME_AT_ONCE }, async () => {
          for (let next = this.left.shift(); next !== undefined; next = this.left.shift()) await (await this.adopt(next))?.over;
        }),
      );
    } catch {
      // no storage in this browser: nothing was left either
    } finally {
      this.resuming = false;
    }
  }

  /** Take up a recording from an earlier page and send it; null when there is nothing in it or another tab has it. */
  private adopt(left: DeviceRecording): Promise<Recording | null> {
    const under = this.adopting.get(left.uid);
    if (under !== undefined) return under;
    const adopted = new Promise<Recording | null>((resolve) => {
      const take = async () => {
        const slices = await this.d.store.slices(left.uid);
        let recording = this.registry.get(left.uid);
        if (recording === undefined && slices.length > 0) {
          recording = new Recording(this.shared, { ...left, live: false });
          recording.restore(slices);
          this.registry.set(left.uid, recording);
          this.forgetLater(recording);
          recording.close(left.ended ?? "interrupted");
        } else if (recording === undefined) await this.d.store.remove(left.uid);
        resolve(recording ?? null);
        await recording?.over;
      };
      const work = async () => {
        if (this.locks !== null) await this.locks.request(lockName(left.uid), { ifAvailable: true }, (lock) => (lock === null ? undefined : take()));
        // Without locks: a recording somebody is still making was written to a moment ago.
        else if (this.now() - left.updatedAt > 30_000) await take();
      };
      void work()
        .catch(() => undefined)
        .finally(() => {
          this.adopting.delete(left.uid);
          resolve(null);
        });
    });
    this.adopting.set(left.uid, adopted);
    return adopted;
  }

  /** Listen to the page and the network until `signal` aborts. Recordings under way go on regardless. */
  start(signal: AbortSignal): void {
    const { win } = this.d;
    const each = (act: (r: Recording) => void) => {
      for (const recording of this.registry.values()) if (!recording.isOver) act(recording);
    };
    const back = (stuckMs: number) => {
      each((r) => r.poke(stuckMs));
      void this.resume();
    };
    win.addEventListener("online", () => back(0), { signal });
    win.addEventListener("pageshow", () => back(STUCK_MS), { signal });
    win.addEventListener("offline", () => each((r) => r.lostNetwork()), { signal });
    win.addEventListener("pagehide", () => each((r) => r.flush()), { signal });
    win.document.addEventListener("visibilitychange", () => (win.document.visibilityState === "visible" ? back(STUCK_MS) : each((r) => r.flush())), { signal });
    const timer = win.setInterval(() => void this.resume(), SWEEP_MS);
    signal.addEventListener("abort", () => win.clearInterval(timer), { once: true });
    void this.resume();
  }

  // ---- for the recordings page
  /** Recordings the server does not have in full yet, newest first. */
  items(): DeviceItem[] {
    const here = [...this.registry.values()].filter((r) => !r.isOver && r.size > 0).map((r) => r.item());
    const left = this.left.filter((r) => !this.registry.has(r.uid)).map(
      (r): DeviceItem => ({ uid: r.uid, remoteUid: r.remoteUid, surface: r.surface, startedAt: r.startedAt, bytes: r.bytes, sentBytes: 0, state: "waiting", trouble: null, attended: false }),
    );
    return [...here, ...left].sort((a, b) => b.startedAt - a.startedAt);
  }
  /** The audio of one that is still on this device. */
  async audio(uid: string): Promise<{ data: Uint8Array<ArrayBuffer>; mime: string } | null> {
    const recording = this.registry.get(uid);
    if (recording !== undefined) return { data: recording.audio, mime: recording.mime };
    const left = (await this.d.store.list()).find((r) => r.uid === uid);
    return left === undefined ? null : { data: join(await this.d.store.slices(uid)), mime: left.mime };
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }
  private changed(): void {
    if (this.announcing) return;
    this.announcing = true;
    setTimeout(() => {
      this.announcing = false;
      for (const listener of this.listeners) listener();
    }, 150);
  }
}

const lockName = (uid: string) => `local-voice:${uid}`;

function isPhone(win: Window): boolean {
  return typeof win.matchMedia === "function" && win.matchMedia("(pointer: coarse)").matches;
}
