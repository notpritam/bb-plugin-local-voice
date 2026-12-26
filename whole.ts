// A whole recording → text. Engines are tried in order (ElevenLabs, then
// Whisper on the server), and an answer that is too short for the speech in the
// audio does not count: the next engine gets a turn and the fuller text wins.
import type { Session } from "./realtime.js";
import { DEAD_MIC_NOTE, SHORT_TEXT_NOTE, looksTruncated, meterOf } from "./speech.js";
import { PCM_BYTES_PER_MS, SILENCE_DBFS, pcmRmsDb, type ChunkText, type SessionResult } from "./stream.js";
import { sentence } from "./whisper.js";

export type EngineName = "scribe" | "whisper";
export const ENGINE_LABELS: Record<EngineName, string> = { scribe: "ElevenLabs", whisper: "Whisper" };

export interface WholeDeps {
  engines: readonly EngineName[];
  /** Container bytes, complete or cut off → 16 kHz mono s16le PCM. */
  decode: (bytes: Buffer, signal: AbortSignal) => Promise<Buffer>;
  /** ElevenLabs over the whole clip, with its own retries. */
  scribe: (pcm: Buffer, signal: AbortSignal) => Promise<SessionResult>;
  whisper: (pcm: Buffer, signal: AbortSignal) => Promise<ChunkText>;
  /** The model name to show for a Whisper transcript. */
  whisperModel: string;
  polish: ((text: string, translate: boolean, signal: AbortSignal) => Promise<string | null>) | null;
  translate: boolean;
  /** An engine is starting; `why` says what went wrong with the one before it. */
  onStage?: (engine: EngineName, why: string | null) => void;
  now?: () => number;
}

type Answer = Extract<SessionResult, { ok: true }>;

export class WholeSession implements Session {
  private readonly parts: Buffer[] = [];
  private readonly controller = new AbortController();
  private finished = false;
  private lastActivity: number;
  private readonly now: () => number;

  constructor(private readonly o: WholeDeps) {
    this.now = o.now ?? (() => Date.now());
    this.lastActivity = this.now();
  }

  get lastActivityAt(): number {
    return this.lastActivity;
  }

  append(slice: Buffer): void {
    if (this.finished || slice.length === 0) return;
    this.parts.push(slice);
    this.lastActivity = this.now();
  }

  cancel(): void {
    this.finished = true;
    this.controller.abort();
  }

  async finish(): Promise<SessionResult> {
    const cancelled: SessionResult = { ok: false, code: "cancelled", message: "The recording was cancelled." };
    if (this.finished) return cancelled;
    this.finished = true;
    const signal = this.controller.signal;
    let pcm: Buffer;
    try {
      pcm = await this.o.decode(Buffer.concat(this.parts), signal);
    } catch (error) {
      if (signal.aborted) return cancelled;
      return { ok: false, code: "decode_failed", message: error instanceof Error ? error.message : String(error), cause: error };
    }
    const durationMs = Math.round(pcm.length / PCM_BYTES_PER_MS);
    const meter = meterOf(pcm);
    const speechMs = meter.speechMs;
    // Nothing to recognise, and engines invent words in silence.
    if (pcmRmsDb(pcm) < SILENCE_DBFS && speechMs === 0) {
      const silence: Answer = { ok: true, text: "", rawText: "", language: null, durationMs, asrMs: 0, polishMs: null, polished: false, translated: false, chunks: 0, speechMs };
      return meter.dead ? { ...silence, note: DEAD_MIC_NOTE } : silence;
    }
    let best: Answer | null = null;
    const problems: string[] = [];
    for (const engine of this.o.engines) {
      this.o.onStage?.(engine, problems[problems.length - 1] ?? null);
      const result = engine === "scribe" ? await this.o.scribe(pcm, signal) : await this.whisper(pcm, durationMs);
      if (signal.aborted) return cancelled;
      if (!result.ok) {
        problems.push(sentence(result.message));
        continue;
      }
      if (best === null || result.rawText.length > best.rawText.length) best = { ...result, engine, speechMs };
      if (!looksTruncated(result.rawText, speechMs)) break;
      problems.push(`${ENGINE_LABELS[engine]} returned too little text.`);
    }
    if (best === null) return { ok: false, code: "asr_failed", message: problems.join(" ") };
    if (!looksTruncated(best.rawText, speechMs)) return best;
    if (best.rawText === "") return { ok: false, code: "no_words", message: "No words were recognised." };
    return { ...best, note: SHORT_TEXT_NOTE };
  }

  private async whisper(pcm: Buffer, durationMs: number): Promise<SessionResult> {
    const signal = this.controller.signal;
    const started = this.now();
    let heard: ChunkText;
    try {
      heard = await this.o.whisper(pcm, signal);
    } catch (error) {
      return { ok: false, code: "asr_failed", message: error instanceof Error ? error.message : String(error), cause: error };
    }
    const rawText = heard.text.trim();
    const translated = this.o.translate && heard.language !== null && heard.language.toLowerCase() !== "english";
    const raw: Answer = { ok: true, text: rawText, rawText, language: heard.language, durationMs, asrMs: this.now() - started, polishMs: null, polished: false, translated: false, chunks: 1, model: this.o.whisperModel };
    if (rawText === "" || this.o.polish === null) return raw;
    const polishStarted = this.now();
    try {
      const polished = await this.o.polish(rawText, this.o.translate, signal);
      if (polished === null || polished.trim() === "") return raw;
      return { ...raw, text: polished.trim(), polishMs: this.now() - polishStarted, polished: true, translated };
    } catch {
      return raw;
    }
  }
}
