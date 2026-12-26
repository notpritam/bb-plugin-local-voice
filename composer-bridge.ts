// bb's own composer mic records with MediaRecorder and POSTs the clip to
// `/api/v1/system/voice-transcription`, which bb bounds at 10 s per attempt.
// This bridge, installed by the content script, wraps both: the recorder's
// slices go into the outbox while the user speaks, and bb's request is answered
// with the text of the recording it is about. bb's UI is untouched.
import type { Outbox, Recording } from "./outbox";
import { TranscriptionFailed, isAbort, markSeen, type RpcTransport } from "./rec-client";
import { SLICE_MS } from "./voice-capture";

export const BB_VOICE_PATH = "/api/v1/system/voice-transcription";
/** bb posts its clip right after the recorder stops; one it has not asked about by then was cancelled. */
export const CLAIM_MS = 3000;

export interface BridgeDeps {
  win: Window & typeof globalThis;
  rpc: RpcTransport;
  outbox: Outbox;
}

export interface ComposerBridge {
  /** The window's original MediaRecorder: the dock and the phone recorder use this one, so they are not bridged themselves. */
  NativeMediaRecorder: typeof MediaRecorder;
  uninstall(): void;
}

function isAudioOnly(stream: MediaStream): boolean {
  return stream.getAudioTracks().length > 0 && stream.getVideoTracks().length === 0;
}

function isBbVoiceRequest(input: RequestInfo | URL, init: RequestInit | undefined, origin: string): boolean {
  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "POST") return false;
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw, origin).pathname === BB_VOICE_PATH;
  } catch {
    return false;
  }
}

function formFile(init: RequestInit | undefined): File | null {
  const body = init?.body;
  if (!(body instanceof FormData)) return null;
  const file = body.get("file");
  return file instanceof File ? file : null;
}

/** What bb's composer shows after "Voice input failed ·". A phone has room for about 18 characters of it, so the first words say that the audio is safe. */
export function describeFailure(error: unknown): string {
  if (error instanceof TranscriptionFailed && error.clipId !== null) return `Audio saved. ${error.message}`;
  return error instanceof Error && error.message !== "" ? error.message : "Voice transcription failed.";
}

export function installComposerBridge({ win, rpc, outbox }: BridgeDeps): ComposerBridge {
  const NativeRecorder = win.MediaRecorder;
  const nativeFetch = win.fetch;

  class BridgedMediaRecorder extends NativeRecorder {
    private bbs = false;

    constructor(stream: MediaStream, options?: MediaRecorderOptions) {
      super(stream, options);
      if (!isAudioOnly(stream)) return;
      let recording: Recording | null = null;
      this.addEventListener("start", () => {
        recording = outbox.record("composer", this.mimeType || options?.mimeType || "audio/webm");
      });
      this.addEventListener("dataavailable", (event) => recording?.append((event as BlobEvent).data));
      this.addEventListener("stop", () => {
        recording?.stop();
        // Only what bb's composer recorded is worth keeping when nobody asks for its text.
        recording?.expectClaim(CLAIM_MS, this.bbs ? "keep" : "drop");
      });
    }

    override start(timeslice?: number): void {
      this.bbs = timeslice === SLICE_MS;
      super.start(timeslice);
    }
  }

  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const bridgedFetch: typeof fetch = async (input, init) => {
    const file = isBbVoiceRequest(input, init, win.location.origin) ? formFile(init) : null;
    if (file === null) return nativeFetch.call(win, input, init);
    const signal = init?.signal ?? undefined;
    try {
      const recording = await outbox.claim(file.size);
      // Not one of ours: an older recording, or a recorder that was running before the bridge.
      const { id, text } =
        recording === null
          ? await outbox.transcribe({ data: new Uint8Array(await file.arrayBuffer()), mime: file.type || "audio/webm", surface: "composer" }, signal)
          : await recording.finish(signal);
      void markSeen(rpc, id);
      return json(200, { text });
    } catch (error) {
      if (isAbort(error)) throw error;
      // The shape of bb's own errors: anything else is shown to the user as it is, braces and all.
      return json(502, { code: "transcription_failed", message: describeFailure(error) });
    }
  };

  try {
    win.MediaRecorder = BridgedMediaRecorder as typeof MediaRecorder;
    win.fetch = bridgedFetch;
  } catch {
    // A locked-down window: the dock still works, bb's composer keeps bb's path.
    return { NativeMediaRecorder: NativeRecorder, uninstall: () => undefined };
  }
  return {
    NativeMediaRecorder: NativeRecorder,
    // Recordings under way carry on: they feed the outbox, not the bridge.
    uninstall: () => {
      if (win.MediaRecorder === BridgedMediaRecorder) win.MediaRecorder = NativeRecorder;
      if (win.fetch === bridgedFetch) win.fetch = nativeFetch;
    },
  };
}
