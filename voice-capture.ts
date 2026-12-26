// The microphone in the browser: its slices go straight into the outbox while
// the user speaks.
import type { Outbox, Recording } from "./outbox";
import { TranscriptionFailed, markSeen, textOrRetry, type Outcome, type RpcTransport, type Surface } from "./rec-client";
import type { Dictation, Recorder } from "./voice-dock";

export const MIME_PREFERENCE = ["audio/webm", "audio/mp4", "audio/ogg"] as const;
/** The recorder hands over a slice this often: the most a crash can take. bb's composer uses the same. */
export const SLICE_MS = 250;

export function pickMimeType(isSupported: (mimeType: string) => boolean): string | null {
  for (const mimeType of MIME_PREFERENCE) if (isSupported(mimeType)) return mimeType;
  return null;
}

export function isVoiceSupported(win: Window = window): boolean {
  const mediaDevices = (win.navigator as Navigator | undefined)?.mediaDevices;
  return (
    win.isSecureContext === true &&
    typeof mediaDevices?.getUserMedia === "function" &&
    typeof (win as Window & { MediaRecorder?: unknown }).MediaRecorder === "function"
  );
}

/** What a failure says on the dock. The audio is safe in every case; only a failed transcription has something to retry. */
export function describeDockFailure(error: unknown): string {
  if (error instanceof TranscriptionFailed && error.clipId !== null) return `Audio saved. ${error.message} Click to try again.`;
  return error instanceof Error && error.message !== "" ? error.message : "Voice transcription failed.";
}

export interface MicrophoneRecording {
  recording: Recording;
  /** Stop, and let go of the microphone. Resolves when every slice is in the recording. */
  halt(): Promise<void>;
}

/** Record a microphone stream into the outbox. The stream is closed when this fails, and by `halt`. */
export function recordMicrophone(o: { stream: MediaStream; Recorder: typeof MediaRecorder; mime: string | null; surface: Surface; outbox: Outbox }): MicrophoneRecording {
  const close = () => {
    for (const track of o.stream.getTracks()) track.stop();
  };
  let recorder: MediaRecorder;
  try {
    recorder = o.mime === null ? new o.Recorder(o.stream) : new o.Recorder(o.stream, { mimeType: o.mime });
    recorder.start(SLICE_MS);
  } catch (error) {
    close();
    throw error;
  }
  const recording = o.outbox.record(o.surface, recorder.mimeType || o.mime || "audio/webm");
  recorder.ondataavailable = (event) => recording.append(event.data);
  // A recorder also stops by itself, after an error or with its microphone; what it heard until then counts.
  const stopped = new Promise<void>((resolve) => (recorder.onstop = () => resolve()));
  return {
    recording,
    async halt() {
      if (recorder.state !== "inactive") recorder.stop();
      await stopped;
      close();
      recording.stop();
      await recording.read;
    },
  };
}

function dictation(rpc: RpcTransport, { id, text }: Outcome): Dictation {
  return { text, used: () => void markSeen(rpc, id) };
}

export interface CaptureDeps {
  rpc: RpcTransport;
  outbox: Outbox;
  Recorder: typeof MediaRecorder;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
}

/** The dock's recorder. */
export async function createStreamingRecorder({ rpc, outbox, Recorder: Impl, getUserMedia = (c) => navigator.mediaDevices.getUserMedia(c) }: CaptureDeps): Promise<Recorder> {
  const stream = await getUserMedia({ audio: true });
  const { recording, halt } = recordMicrophone({ stream, Recorder: Impl, mime: pickMimeType((m) => Impl.isTypeSupported(m)), surface: "field", outbox });
  return {
    async stop() {
      await halt();
      return dictation(rpc, await recording.finish());
    },
    cancel: () => void halt().then(() => recording.discard()),
    leave: () => void halt().then(() => recording.close()),
  };
}

/** The dock's retry of a recording the server has. */
export async function retryRecording(rpc: RpcTransport, clipId: number): Promise<Dictation> {
  return dictation(rpc, await textOrRetry(rpc, clipId, null));
}
