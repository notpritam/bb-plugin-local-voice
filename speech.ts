// How much of a recording is speech, from its loudness alone. Used to notice
// a transcript that lost most of what was said: a normal dictation carries
// 13+ characters per second of speech, a truncated one 0 to 2.
import { PCM_BYTES_PER_MS } from "./stream.js";

const FRAME_MS = 30;
const FRAME_BYTES = FRAME_MS * PCM_BYTES_PER_MS;
/** Never treat anything quieter than this as speech, however quiet the room. */
const FLOOR_DBFS = -45;
/** Speech stands at least this far above the room's own noise. */
const ABOVE_NOISE_DB = 12;
/** Even a quiet room is louder than this; a microphone that is muted or gone is not. */
const DEAD_DBFS = -70;
const MIN_DEAD_MS = 2000;

/** Fed 16 kHz mono s16le as it is decoded; keeps one loudness value per 30 ms. */
export class SpeechMeter {
  private readonly levels: number[] = [];
  private carry: Buffer = Buffer.alloc(0);

  push(pcm: Buffer): void {
    const joined = this.carry.length === 0 ? pcm : Buffer.concat([this.carry, pcm]);
    let at = 0;
    for (; at + FRAME_BYTES <= joined.length; at += FRAME_BYTES) {
      let sum = 0;
      for (let i = at; i < at + FRAME_BYTES; i += 2) {
        const s = joined.readInt16LE(i) / 32768;
        sum += s * s;
      }
      const rms = Math.sqrt(sum / (FRAME_BYTES / 2));
      this.levels.push(rms === 0 ? -120 : 20 * Math.log10(rms));
    }
    this.carry = Buffer.from(joined.subarray(at));
  }

  /** Not one frame rose above what a muted or dead microphone gives. */
  get dead(): boolean {
    return this.levels.length * FRAME_MS >= MIN_DEAD_MS && this.levels.every((level) => level < DEAD_DBFS);
  }

  get speechMs(): number {
    if (this.levels.length === 0) return 0;
    const sorted = [...this.levels].sort((a, b) => a - b);
    const noise = sorted[Math.floor(sorted.length / 10)]!;
    const threshold = Math.max(noise + ABOVE_NOISE_DB, FLOOR_DBFS);
    return this.levels.filter((level) => level > threshold).length * FRAME_MS;
  }
}

export function meterOf(pcm: Buffer): SpeechMeter {
  const meter = new SpeechMeter();
  meter.push(pcm);
  return meter;
}

/** Below this much speech a short or empty transcript proves nothing. */
export const MIN_SPEECH_MS = 4000;
/** Fewer characters than this per second of speech means words went missing. */
export const MIN_CHARS_PER_SPEECH_SECOND = 5;

export const DEAD_MIC_NOTE = "Only silence was recorded. Check the microphone.";
/** What the recordings list says when every engine came back short. */
export const SHORT_TEXT_NOTE = "The text looks short for this much speech. Check it against the audio.";

/** True when the text is too short for the speech in the audio. */
export function looksTruncated(text: string, speechMs: number): boolean {
  if (speechMs < MIN_SPEECH_MS) return false;
  return text.trim().length < (speechMs / 1000) * MIN_CHARS_PER_SPEECH_SECOND;
}
