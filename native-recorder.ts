// bb's phone app records with the phone's own recorder. That hands over one file
// after Stop: until then nothing is stored anywhere else, and it is gone when the
// phone closes the app. This stands in front of it and records in the page
// instead, slice by slice into the outbox. bb still gets its file from Stop.
// Where the page cannot record, the phone's recorder does, and its file goes
// into the outbox before bb sees it.
import { CLAIM_MS } from "./composer-bridge";
import type { Outbox } from "./outbox";
import { fromBase64, toBase64 } from "./rec-client";
import { pickMimeType, recordMicrophone } from "./voice-capture";

/** What the phone's recorder makes. */
const PHONE_MIME = "audio/mp4";
const LEVEL_MS = 33;
/** The page's microphone takes well under a second to open; after this the phone's recorder takes over. */
const OPEN_MS = 6000;
/** A live microphone is never exactly silent. One that still is after this long is dead (a headset may take two seconds to wake up). */
const DEAD_MS = 3000;
const DEAD_LEVEL = 0.00002;

interface NativeBridge {
  request(kind: string, payload: unknown): Promise<unknown>;
  /** Hands an event to the page, as the app does. */
  __receive?(event: unknown): void;
}
/** One recording for bb: Stop gives its file as base64. */
interface Capture {
  stop(): Promise<string>;
  discard(): Promise<void>;
}

/** Shared by every copy of the plugin in this page, so one started before a reload can still be stopped. */
const CURRENT = Symbol.for("bb-local-voice.capture/1");
type Holder = { [CURRENT]?: Capture | null };

export interface NativeRecorderDeps {
  win: Window & typeof globalThis;
  outbox: Outbox;
  /** The window's own MediaRecorder, not the bridged one. */
  Recorder: typeof MediaRecorder;
}

export function installNativeRecorder({ win, outbox, Recorder }: NativeRecorderDeps): () => void {
  const native = (win as { bb?: { native?: NativeBridge } }).bb?.native;
  if (native === undefined || typeof native.request !== "function") return () => undefined;
  const original = native.request;
  const phone = (action: "start" | "stop" | "discard") => original.call(native, "voice-recording", { action });
  const holder = win as Holder;

  /** The phone's recorder. */
  async function phoneCapture(): Promise<Capture> {
    await phone("start");
    const startedAt = Date.now();
    const take = async () => {
      const data = await phone("stop");
      if (typeof data !== "string") throw new Error("The phone's recorder returned nothing.");
      if (data === "") return null;
      return { data, recording: await outbox.take({ data: fromBase64(data), mime: PHONE_MIME, surface: "composer", startedAt }) };
    };
    return {
      async stop() {
        const taken = await take();
        taken?.recording.expectClaim(CLAIM_MS);
        return taken?.data ?? "";
      },
      async discard() {
        (await take())?.recording.discard();
      },
    };
  }

  /** The microphone was silent for the page once; the phone's recorder does the rest until the next reload. */
  let pageIsDeaf = false;

  /** The page's recorder, in the format bb's own page recorder uses on this phone; null when the page cannot record. */
  async function pageCapture(): Promise<Capture | null> {
    const mime = pageIsDeaf || typeof Recorder !== "function" ? null : pickMimeType((type) => Recorder.isTypeSupported(type));
    if (mime === null) return null;
    const stream = await openMicrophone(win);
    if (stream === null) return null;
    const { recording, halt: haltRecorder } = recordMicrophone({ stream, Recorder, mime, surface: "composer", outbox });
    const levels = meter(win, stream);
    const startedAt = Date.now();
    let heard = false;
    let replacement: Promise<Capture> | null = null;

    const halt = async () => {
      clearInterval(timer);
      levels.close();
      await haltRecorder();
    };
    const timer = setInterval(() => {
      const level = levels.read();
      if (level === null) return;
      native?.__receive?.({ type: "voice-level", level: Math.min(1, level) });
      if (level > DEAD_LEVEL) heard = true;
      if (heard || replacement !== null || Date.now() - startedAt < DEAD_MS) return;
      pageIsDeaf = true;
      replacement = halt().then(() => {
        recording.discard();
        return phoneCapture();
      });
      replacement.catch(() => undefined); // reported when bb presses Stop
    }, LEVEL_MS);

    return {
      async stop() {
        if (replacement !== null) return (await replacement).stop();
        await halt();
        recording.expectClaim(CLAIM_MS);
        return toBase64(recording.audio);
      },
      async discard() {
        if (replacement !== null) return (await replacement).discard();
        await halt();
        recording.discard();
      },
    };
  }

  const wrapped: NativeBridge["request"] = async (kind, payload) => {
    if (kind !== "voice-recording") return original.call(native, kind, payload);
    const action = (payload as { action?: unknown } | null)?.action;
    if (action === "start") {
      holder[CURRENT] = (await pageCapture().catch(() => null)) ?? (await phoneCapture());
      return null;
    }
    const current = holder[CURRENT];
    if (current === undefined || current === null) return original.call(native, kind, payload);
    holder[CURRENT] = null;
    if (action === "stop") return current.stop();
    await current.discard();
    return null;
  };

  native.request = wrapped;
  return () => {
    if (native.request === wrapped) native.request = original;
  };
}

/** The microphone, or null when the page does not get it in time. */
async function openMicrophone(win: Window): Promise<MediaStream | null> {
  const opening = win.navigator.mediaDevices.getUserMedia({ audio: true });
  return new Promise((resolve, reject) => {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      resolve(null);
    }, OPEN_MS);
    opening.then((stream) => {
      clearTimeout(timer);
      if (!late) resolve(stream);
      else for (const track of stream.getTracks()) track.stop();
    }, reject);
  });
}

/** Loudness of the stream, 0 … 1; null while it cannot be measured. */
function meter(win: Window & typeof globalThis, stream: MediaStream): { read(): number | null; close(): void } {
  try {
    const context = new win.AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    void context.resume().catch(() => undefined);
    const samples = new Float32Array(analyser.fftSize);
    return {
      read() {
        if (context.state !== "running") return null;
        analyser.getFloatTimeDomainData(samples);
        let energy = 0;
        for (const sample of samples) energy += sample * sample;
        return Math.sqrt(energy / samples.length);
      },
      close: () => void context.close().catch(() => undefined),
    };
  } catch {
    return { read: () => null, close: () => undefined };
  }
}
