import { chmod, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { experimental_defineHostEntry, type ExperimentalHostRpcContext } from "@get-bb/plugin-sdk/host";
import { classifyTexts } from "./classify.js";
import { SESSION_IDLE_MS, SessionRegistry, createSession, type RecordingConfig, type SessionEntry } from "./recording.js";
import { formatFn, selectEngine, type FormatFn } from "./engine.js";
import { ClaudeFormatter, type ClaudeRuntime } from "./formatter.js";
import { findLocalModel } from "./local-whisper.js";
import { generatePersona } from "./profile.js";
import { LOCAL_VOICE_SERVICE_ID, hostSignals, serverHostContract, whisperConfigSchema, type ClaudeRoute, type WhisperConfig } from "./contract.js";
import { API_KEY_FILE, DEFAULT_STT_MODEL, readApiKey } from "./scribe.js";
import { runCommand, transcribeAudio } from "./transcribe.js";
import { DEFAULT_CONFIG, failure } from "./whisper.js";
import type { EngineName } from "./whole.js";

export const hostContract = serverHostContract;
type Context = ExperimentalHostRpcContext<typeof hostSignals>;

const CONFIG_FILE = "config.json";

async function readConfig(dataDir: string): Promise<WhisperConfig> {
  try {
    const parsed = whisperConfigSchema.safeParse(
      JSON.parse(await readFile(path.join(dataDir, CONFIG_FILE), "utf8")),
    );
    if (parsed.success) return parsed.data;
  } catch {
    // defaults
  }
  return DEFAULT_CONFIG;
}

async function writeConfig(dataDir: string, config: WhisperConfig): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, CONFIG_FILE), JSON.stringify(config, null, 2));
}

/** The Claude CLI runs in a private, empty directory beside the host's data (no project settings, no CLAUDE.md). */
function claudeRuntime(context: Context): ClaudeRuntime {
  return { cwd: path.join(context.experimental_paths.dataDir, "claude-cwd") };
}

/** One formatter per worker: it keeps a warm spare CLI process while dictation is happening. */
let formatter: ClaudeFormatter | null = null;

/** The clean-up for one dictation. Its CLI starts right away, so it is up by the time the text is there. */
function cleanUp(config: WhisperConfig, route: ClaudeRoute | null, context: Context): FormatFn | null {
  if (!config.polish) return null;
  formatter ??= new ClaudeFormatter({
    ...claudeRuntime(context),
    onOutcome: (problem) => void context.experimental_emitSignal("cleanUp", { problem }).catch(() => {}),
  });
  const claude = { model: config.formatModel, route };
  formatter.warm({ ...claude, translate: config.translate });
  return formatFn(formatter, claude);
}

/** Recording sessions live for the worker's lifetime; the outcome of each is one `rec` signal. */
const sessions = new SessionRegistry();
let sweeper: ReturnType<typeof setInterval> | null = null;

type EmitRec = (payload: import("./contract.js").RecSignal) => Promise<void>;

async function finishAndEmit(entry: SessionEntry, emit: EmitRec, lease: { dispose(): Promise<void> } | null): Promise<void> {
  entry.finishing = true;
  try {
    const result = await entry.session.finish();
    if (result.ok) {
      await emit({
        ok: true,
        id: entry.id,
        at: Date.now(),
        engine: result.engine ?? "scribe",
        model: result.model ?? entry.model,
        language: result.language,
        durationMs: Math.round(result.durationMs),
        rawText: result.rawText,
        text: result.text,
        polished: result.polished,
        translated: result.translated,
        asrMs: Math.round(result.asrMs),
        polishMs: result.polishMs === null ? null : Math.round(result.polishMs),
        chunks: result.chunks,
        note: result.note ?? null,
      });
    } else {
      await emit({ ok: false, id: entry.id, at: Date.now(), code: result.code, message: result.message });
    }
  } catch (error) {
    await emit({ ok: false, id: entry.id, at: Date.now(), code: "request_failed", message: error instanceof Error ? error.message : String(error) }).catch(() => {});
  } finally {
    sessions.delete(entry.id, entry);
    await lease?.dispose().catch(() => {});
  }
}

async function recordingConfig(config: WhisperConfig, sttModel: string, format: FormatFn | null, engines: readonly EngineName[], { dataDir, tempDir }: Context["experimental_paths"]): Promise<RecordingConfig> {
  const [apiKey, model] = await Promise.all([readApiKey(dataDir), findLocalModel(config.modelsDir, os.homedir(), readdir)]);
  return {
    sttModel,
    apiKey,
    polish: config.polish,
    translate: config.translate,
    format,
    engines,
    whisper: { model, threads: config.threads },
    tempRoot: tempDir,
  };
}

export default experimental_defineHostEntry({
  contract: hostContract,
  experimental_signals: hostSignals,
  handlers: {
    recStart: async ({ id, mime, model, live, engines, claude }, context) => {
      const config = await readConfig(context.experimental_paths.dataDir);
      const picked = selectEngine(model ?? config.sttModel, config.sttModel);
      const sttModel = picked.kind === "scribe" ? picked.model : DEFAULT_STT_MODEL;
      const session = createSession(await recordingConfig(config, sttModel, cleanUp(config, claude, context), engines, context.experimental_paths), {
        live,
        onStage: (engine, why) => void context.experimental_emitSignal("recStage", { id, engine, why }).catch(() => {}),
      });
      // Retained so the daemon does not idle-stop the worker while a recording is in progress.
      sessions.start({ id, mime, model: sttModel, session, startedAt: Date.now(), lease: context.experimental_retainWorker() });
      if (sweeper === null) {
        sweeper = setInterval(() => {
          for (const dropped of sessions.sweep(Date.now(), SESSION_IDLE_MS)) {
            void context.experimental_emitSignal("rec", { ok: false, id: dropped, at: Date.now(), code: "abandoned", message: "No audio arrived for a while." }).catch(() => {});
          }
          if (sessions.size === 0 && sweeper !== null) {
            clearInterval(sweeper);
            sweeper = null;
          }
        }, 30_000);
        sweeper.unref();
        context.lifecycle.signal.addEventListener("abort", () => sessions.cancelAll(), { once: true });
      }
      return { ok: true as const };
    },
    recAppend: async ({ id, data }) => {
      const entry = sessions.get(id);
      if (entry === null) return { ok: false as const, message: `No recording "${id}" in progress.` };
      entry.session.append(Buffer.from(data, "base64"));
      return { ok: true as const };
    },
    recFinish: async ({ id }, context) => {
      const entry = sessions.get(id);
      if (entry === null) return { ok: false as const, message: `No recording "${id}" in progress.` };
      if (entry.finishing) return { ok: true as const };
      void finishAndEmit(entry, (payload) => context.experimental_emitSignal("rec", payload), entry.lease);
      return { ok: true as const };
    },
    recCancel: async ({ id }) => {
      const entry = sessions.get(id);
      if (entry === null) return { ok: true as const };
      entry.session.cancel();
      sessions.delete(id, entry);
      await entry.lease?.dispose().catch(() => {});
      return { ok: true as const };
    },
    recActive: async () => ({ ids: sessions.ids }),
    configure: async (config, context) => {
      await writeConfig(context.experimental_paths.dataDir, config);
      return { ok: true as const };
    },
    setApiKey: async ({ key }, context) => {
      const dataDir = context.experimental_paths.dataDir;
      await mkdir(dataDir, { recursive: true });
      const file = path.join(dataDir, API_KEY_FILE);
      await writeFile(file, `${key.trim()}\n`, { mode: 0o600 });
      await chmod(file, 0o600);
      return { ok: true as const };
    },
    classify: async ({ texts, claude }, context) => {
      const { formatModel: model } = await readConfig(context.experimental_paths.dataDir);
      return { labels: await classifyTexts(claudeRuntime(context), { texts, model, route: claude, signal: context.signal }) };
    },
    profile: async ({ sample, stats, claude }, context) => {
      const { formatModel: model } = await readConfig(context.experimental_paths.dataDir);
      const persona = await generatePersona(claudeRuntime(context), { sample, stats, model, route: claude, signal: context.signal });
      return persona === null ? { ok: false as const } : { ok: true as const, ...persona };
    },
    "ai.voice.transcribe": async (input, context) => {
      if (input.serviceId !== LOCAL_VOICE_SERVICE_ID) {
        return failure("request_failed", `This plugin serves no AI service "${input.serviceId}".`);
      }
      const dataDir = context.experimental_paths.dataDir;
      const config = await readConfig(dataDir);
      const format = selectEngine(input.model, config.sttModel).kind === "scribe" ? cleanUp(config, input.claude, context) : null;
      try {
        const result = await transcribeAudio(
          {
            model: input.model,
            audioBase64: input.audioBase64,
            mimeType: input.mimeType,
            prompt: input.prompt,
            timeoutMs: input.timeoutMs,
          },
          {
            config,
            homeDir: os.homedir(),
            tempRoot: context.experimental_paths.tempDir,
            run: runCommand,
            signal: context.signal,
            apiKey: await readApiKey(dataDir),
            format,
          },
        );
        if (!result.ok) return result;
        if (result.text !== "") {
          const { details } = result;
          try {
            await context.experimental_emitSignal("clip", {
              at: Date.now(),
              filename: input.filename,
              mimeType: input.mimeType,
              language: details.language,
              durationMs: details.durationMs,
              rawText: details.rawText,
              text: result.text,
              polished: details.polished,
              translated: details.translated,
              asrMs: details.asrMs,
              polishMs: details.polishMs,
              engine: details.engine,
              model: input.model,
            });
          } catch {
            // Insights are best-effort; never fail the transcription over them.
          }
        }
        return { ok: true as const, model: result.model, text: result.text };
      } catch (error) {
        return failure("request_failed", error instanceof Error ? error.message : String(error));
      }
    },
  },
  dispose: async () => {
    sessions.cancelAll();
    formatter?.dispose();
    formatter = null;
  },
});
