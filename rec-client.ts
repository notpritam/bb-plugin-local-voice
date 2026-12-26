// Calls from the page to the plugin's server, and what can go wrong with them.
import type { RecResultDto } from "./insights/rpc";

export type Surface = "composer" | "field" | "cli" | "other";

export interface CallOptions {
  signal?: AbortSignal;
  /** Let the request outlive the page (the browser allows 64 KB for all of them together). */
  keepalive?: boolean;
}
export interface RpcTransport {
  call<T>(method: string, input: unknown, options?: CallOptions): Promise<T>;
}

export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** `POST /api/v1/plugins/<id>/rpc/<method>` with the input as the JSON body. */
export function createRpcTransport(pluginId: string, fetchImpl: typeof fetch = fetch, base = ""): RpcTransport {
  return {
    async call<T>(method: string, input: unknown, options: CallOptions = {}): Promise<T> {
      const response = await fetchImpl(`${base}/api/v1/plugins/${pluginId}/rpc/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input ?? null),
        credentials: "same-origin",
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.keepalive === true ? { keepalive: true } : {}),
      });
      type Envelope = { ok?: boolean; result?: T; error?: { code?: string; message?: string } | string };
      let json: Envelope | null = null;
      try {
        json = (await response.json()) as Envelope;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        json = null;
      }
      if (json === null || json.ok !== true) {
        const error = json?.error;
        const message = typeof error === "string" ? error : (error?.message ?? `bb answered ${response.status}`);
        const code = typeof error === "object" && error !== null && typeof error.code === "string" ? error.code : `http_${response.status}`;
        throw new RpcError(code, message);
      }
      return json.result as T;
    },
  };
}

export function newClipUid(random: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n))): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  return `clip-${[...random(16)].map((b) => alphabet[b % alphabet.length]).join("")}`;
}

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) binary += String.fromCharCode(...bytes.subarray(i, i + step));
  return btoa(binary);
}
export function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function join(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The recording is safe on the server, but there is no text (yet). */
export class TranscriptionFailed extends Error {
  constructor(
    message: string,
    readonly clipId: number | null,
  ) {
    super(message);
    this.name = "TranscriptionFailed";
  }
}
/** Nothing is wrong with the recording, but the server cannot be reached: it goes on by itself and the text comes later. */
export class TextLater extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TextLater";
  }
}

export function abortError(): Error {
  return Object.assign(new Error("aborted"), { name: "AbortError" });
}
export function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Longest the server holds a call that waits for a text (~25 s), and some room for a slow line. */
export const WAIT_CALL_MS = 40_000;
const GIVE_UP_MS = 20 * 60_000;

export interface Outcome {
  id: number;
  text: string;
}

/**
 * Wait for the text of a recording the server has, through dropped connections. `first` is an
 * answer already in hand. Throws TranscriptionFailed or TextLater; the recording is safe.
 */
export async function waitForText(rpc: RpcTransport, id: number, first: RecResultDto | null, signal?: AbortSignal): Promise<Outcome> {
  const started = Date.now();
  let result: RecResultDto = first ?? { status: "pending" };
  let failures = 0;
  for (;;) {
    if (result.status === "done") {
      // Nothing was said, or the microphone was dead: only the second is worth a message.
      if (result.text === "" && result.note !== null) throw new TranscriptionFailed(result.note, id);
      return { id, text: result.text };
    }
    if (result.status === "failed") throw new TranscriptionFailed(result.message, id);
    if (Date.now() - started > GIVE_UP_MS || failures > 4) throw new TextLater("Saved. The text will be in Recordings.");
    try {
      result = await callWithin<RecResultDto>(rpc, "clip_wait", { id }, WAIT_CALL_MS, signal);
      failures = 0;
    } catch (error) {
      if (signal?.aborted) throw abortError();
      failures += 1;
      await pause(500 * 2 ** failures, signal);
    }
  }
}

/** One call with a time limit, abandoned early when `signal` aborts. */
export async function callWithin<T>(rpc: RpcTransport, method: string, input: unknown, ms: number, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw abortError();
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, ms);
  try {
    return await Promise.race([
      rpc.call<T>(method, input, { signal: controller.signal }),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(signal?.aborted ? abortError() : new Error("The server did not answer in time.")), { once: true })),
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** The text of a recording the server has already; one it gave up on is transcribed again. */
export async function textOrRetry(rpc: RpcTransport, id: number, first: RecResultDto | null, signal?: AbortSignal): Promise<Outcome> {
  try {
    return await waitForText(rpc, id, first, signal);
  } catch (error) {
    if (!(error instanceof TranscriptionFailed)) throw error;
    return transcribeAgain(rpc, id, signal);
  }
}

/** The text reached the user (or they do not want it): do not offer it again. */
export async function markSeen(rpc: RpcTransport, id: number): Promise<void> {
  for (const rest of [1000, 5000, 30_000, 0]) {
    try {
      await rpc.call("rec_seen", { id }, { keepalive: true });
      return;
    } catch {
      if (rest > 0) await pause(rest);
    }
  }
}

/** Transcribe a kept recording again and wait for the text. */
export async function transcribeAgain(rpc: RpcTransport, clipId: number, signal?: AbortSignal): Promise<Outcome> {
  const started = await rpc.call<{ ok: boolean; message?: string }>("clip_transcribe", { id: clipId, engine: "auto", fresh: true }).catch((error: unknown) => {
    throw new TranscriptionFailed(error instanceof Error ? error.message : String(error), clipId);
  });
  if (!started.ok) throw new TranscriptionFailed(started.message ?? "Could not transcribe it again.", clipId);
  return waitForText(rpc, clipId, null, signal);
}
