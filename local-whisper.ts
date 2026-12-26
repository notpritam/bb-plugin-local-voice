// Speech-to-text on the server itself: whisper.cpp with a model that is already on
// disk. The fallback when ElevenLabs cannot answer, and an engine of its own.
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { EngineError, languageName } from "./scribe.js";
import { PCM_BYTES_PER_MS, pcmToWav, type ChunkText } from "./stream.js";
import type { Runner } from "./transcribe.js";
import { cleanTranscript, complaint, expandHome } from "./whisper.js";

/** Best first. The English-only models come last: dictation may mix Hindi and English. */
const MODELS = ["large-v3-turbo", "large-v3-turbo-q5_0", "large-v3", "medium", "small", "base", "small.en", "base.en"] as const;
/** Where models live besides the configured folder. */
const MORE_DIRS = ["~/.cache/whisper-models", "~/.bb/whisper-models"] as const;
const VAD_MODEL = /^ggml-silero-.*\.bin$/u;

export interface LocalModel {
  name: string;
  path: string;
  /** The voice-activity model beside it, which keeps Whisper from inventing words in silence. */
  vadPath: string | null;
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

/** The best model on this machine: the configured folder first, then the usual ones. */
export async function findLocalModel(modelsDir: string, homeDir: string, listDir: (dir: string) => Promise<string[]>): Promise<LocalModel | null> {
  const dirs = [...new Set([modelsDir, ...MORE_DIRS].map((dir) => expandHome(dir, homeDir)))];
  const listings = await Promise.all(dirs.map(async (dir) => ({ dir, files: await listDir(dir).catch(() => [] as string[]) })));
  const vad = listings.flatMap(({ dir, files }) => files.filter((f) => VAD_MODEL.test(f)).map((f) => path.join(dir, f)))[0] ?? null;
  for (const name of MODELS) {
    const at = listings.find(({ files }) => files.includes(`ggml-${name}.bin`));
    if (at !== undefined) return { name, path: path.join(at.dir, `ggml-${name}.bin`), vadPath: vad };
  }
  return null;
}

/** A minute to load, then up to six times the length of the audio on a busy machine. */
export function whisperTimeoutMs(durationMs: number): number {
  return 120_000 + durationMs * 6;
}

/** One Whisper run at a time: two would each take twice as long. */
let queue: Promise<unknown> = Promise.resolve();
function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const next = queue.then(job, job);
  queue = next.catch(() => undefined);
  return next;
}

export interface LocalWhisperDeps {
  model: LocalModel | null;
  threads: number;
  tempRoot: string;
  run: Runner;
  signal: AbortSignal;
}

export async function transcribeLocally(pcm: Buffer, deps: LocalWhisperDeps): Promise<ChunkText> {
  const model = deps.model;
  if (model === null) throw new EngineError("service_unavailable", "No Whisper model is on this machine.");
  return inTurn(async () => {
    if (deps.signal.aborted) throw new EngineError("timeout", "Whisper was stopped.");
    await mkdir(deps.tempRoot, { recursive: true });
    const dir = await mkdtemp(path.join(deps.tempRoot, "bb-whisper-"));
    try {
      const wav = path.join(dir, "audio.wav");
      const out = path.join(dir, "out");
      await writeFile(wav, pcmToWav(pcm), { mode: 0o600 });
      const args = ["-m", model.path, "-f", wav, "-l", "auto", "-t", String(deps.threads), "-np", "-nt", "-sns", "-oj", "-of", out];
      if (model.vadPath !== null) args.push("--vad", "--vad-model", model.vadPath);
      const result = await deps.run("whisper-cli", args, { signal: deps.signal, timeoutMs: whisperTimeoutMs(pcm.length / PCM_BYTES_PER_MS) });
      if (result.missing) throw new EngineError("service_unavailable", "whisper-cli is not installed on this machine.");
      if (result.timedOut) throw new EngineError("timeout", "Whisper did not finish in time.");
      if (result.code !== 0) throw new EngineError("request_failed", `Whisper failed: ${complaint(result.stderr) || `exit code ${result.code}`}`);
      return (await exists(`${out}.json`)) ? parseOutput(await readFile(`${out}.json`, "utf8"), result.stdout) : { language: null, text: cleanTranscript(result.stdout) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

/** whisper.cpp's JSON carries the language beside the text; plain output is the fallback. */
export function parseOutput(json: string, stdout: string): ChunkText {
  try {
    const parsed = JSON.parse(json) as { result?: { language?: unknown }; transcription?: { text?: unknown }[] };
    const text = (parsed.transcription ?? []).map((part) => (typeof part.text === "string" ? part.text : "")).join(" ");
    return { language: languageName(parsed.result?.language), text: cleanTranscript(text) };
  } catch {
    return { language: null, text: cleanTranscript(stdout) };
  }
}
