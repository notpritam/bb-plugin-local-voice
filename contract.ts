import { defineRpcContract, type ExperimentalHostSignals } from "@get-bb/plugin-sdk";
import { z } from "zod";

/** Stable voice service id selected through Settings > AI services. */
export const LOCAL_VOICE_SERVICE_ID = "local";

export const whisperConfigSchema = z
  .object({
    /** whisper.cpp fallback: where ggml-<model>.bin files live. */
    modelsDir: z.string().min(1),
    /** whisper-cli thread count. */
    threads: z.number().int().min(1).max(64),
    /** The formatter outputs English (translating when needed); off keeps the spoken language, Hindi in Latin letters. */
    translate: z.boolean(),
    /** Run the formatter (fillers, punctuation, lists, identifiers, script) on every clip. */
    polish: z.boolean(),
    /** ElevenLabs speech-to-text model id. */
    sttModel: z.string().min(1).default("scribe_v2"),
    /** Claude model alias for the formatter, classify and the voice profile. */
    formatModel: z.string().min(1).default("haiku"),
  });
// Not strict on purpose: a config.json saved by an older version (serverUrl, polishModel, claudeProxy) still parses; unknown keys are dropped.
export type WhisperConfig = z.infer<typeof whisperConfigSchema>;

/**
 * bb's Account Pooler as the way to Claude; null = the host's own Claude Code login. It holds a token,
 * so it comes along with every call that may need it and is neither stored nor logged.
 */
export const claudeRouteSchema = z.object({ baseUrl: z.string().min(1), token: z.string().min(1) }).strict();
export type ClaudeRoute = z.infer<typeof claudeRouteSchema>;
const claude = claudeRouteSchema.nullable();

/** One transcription job: the recording's uid, plus a suffix when it is transcribed again. */
const jobId = z.string().regex(/^[a-z0-9-]{8,80}$/u);
/** Part of a recording, base64 (≤ 4 MiB decoded; bb caps a host call at 8 MiB). A longer recording takes several calls. */
export const HOST_SLICE_BYTES = 4 * 1024 * 1024;
const slice = z.string().max(6_000_000);
export const engineSchema = z.enum(["scribe", "whisper"]);

export const CATEGORIES = ["prompt", "note", "message", "code", "other"] as const;
export type Category = (typeof CATEGORIES)[number];

const recAck = z.union([z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), message: z.string() }).strict()]);

/** What the server calls on the host worker. */
export const serverHostContract = defineRpcContract({
  "ai.voice.transcribe": {
    input: z.object({
      serviceId: z.string().min(1), model: z.string().min(1),
      audioBase64: z.string().max(12_000_000), mimeType: z.string(),
      filename: z.string(), prompt: z.string().nullable(),
      timeoutMs: z.number().int().positive(),
      claude,
    }).strict(),
    output: z.union([
      z.object({ ok: z.literal(true), model: z.string(), text: z.string() }).strict(),
      z.object({ ok: z.literal(false), code: z.enum(["timeout", "rate_limited", "service_unavailable", "auth_required", "request_failed", "invalid_response"]), message: z.string() }).strict(),
    ]),
  },
  configure: {
    input: whisperConfigSchema,
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  /** Store the ElevenLabs key (from the secret setting) in the host's data dir, mode 600. */
  setApiKey: {
    input: z.object({ key: z.string().min(1).max(512) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  // ---- Transcription jobs. The recording is already saved on the server; the host only turns it into
  // text, and the outcome comes back as the `rec` signal (no call waits on a model).
  recStart: {
    input: z
      .object({
        id: jobId,
        mime: z.string().min(1),
        model: z.string().min(1).nullable(),
        /** Slices arrive while the user talks (true), or the recording is complete (false). */
        live: z.boolean(),
        /** Engines that may answer, in order. */
        engines: z.array(engineSchema).min(1).max(2),
        claude,
      })
      .strict(),
    output: recAck,
  },
  recAppend: {
    input: z.object({ id: jobId, data: slice }).strict(),
    output: recAck,
  },
  recFinish: {
    input: z.object({ id: jobId }).strict(),
    output: recAck,
  },
  recCancel: {
    input: z.object({ id: jobId }).strict(),
    output: recAck,
  },
  /** The jobs the worker is on. One that is missing was lost with an earlier worker. */
  recActive: {
    input: z.null(),
    output: z.object({ ids: z.array(jobId) }).strict(),
  },
  classify: {
    input: z.object({ texts: z.array(z.string().min(1)).min(1).max(20), claude }).strict(),
    output: z.object({ labels: z.array(z.enum(CATEGORIES).nullable()) }).strict(),
  },
  profile: {
    input: z.object({ sample: z.array(z.string()).max(300), stats: z.string().max(4000), claude }).strict(),
    output: z.union([
      z.object({ ok: z.literal(true), title: z.string(), description: z.string(), catchphrase: z.string(), peakDescription: z.string() }).strict(),
      z.object({ ok: z.literal(false) }).strict(),
    ]),
  },
});

/** One finished dictation, emitted by the host after a successful transcription. */
export const clipSignalSchema = z
  .object({
    at: z.number().int().nonnegative(),
    filename: z.string(),
    mimeType: z.string(),
    language: z.string().nullable(),
    durationMs: z.number().int().nonnegative(),
    rawText: z.string(),
    text: z.string(),
    polished: z.boolean(),
    translated: z.boolean(),
    asrMs: z.number().int().nonnegative().nullable(),
    polishMs: z.number().int().nonnegative().nullable(),
    engine: z.enum(["scribe", "llama", "whisper"]),
    model: z.string(),
  })
  .strict();
export type ClipSignal = z.infer<typeof clipSignalSchema>;

/** The outcome of a transcription job. */
export const recSignalSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      id: jobId,
      at: z.number().int().nonnegative(),
      engine: engineSchema,
      model: z.string(),
      language: z.string().nullable(),
      durationMs: z.number().int().nonnegative(),
      rawText: z.string(),
      text: z.string(),
      polished: z.boolean(),
      translated: z.boolean(),
      asrMs: z.number().int().nonnegative().nullable(),
      polishMs: z.number().int().nonnegative().nullable(),
      chunks: z.number().int().nonnegative(),
      /** Set when the text may be incomplete. */
      note: z.string().nullable(),
    })
    .strict(),
  z.object({ ok: z.literal(false), id: jobId, at: z.number().int().nonnegative(), code: z.string(), message: z.string() }).strict(),
]);
export type RecSignal = z.infer<typeof recSignalSchema>;

/** An engine is starting on a job; `why` says what went wrong with the one before it. */
export const recStageSchema = z.object({ id: jobId, engine: engineSchema, why: z.string().nullable() }).strict();
export type RecStage = z.infer<typeof recStageSchema>;

/** Why Claude did not clean up a text: in words for the user, and the bare cause for the log. */
export const cleanUpProblemSchema = z.object({ message: z.string(), cause: z.string() }).strict();
export type CleanUpProblem = z.infer<typeof cleanUpProblemSchema>;

export const hostSignals = {
  clip: { payload: clipSignalSchema },
  rec: { payload: recSignalSchema },
  recStage: { payload: recStageSchema },
  /** After each text Claude was given: null when it answered. */
  cleanUp: { payload: z.object({ problem: cleanUpProblemSchema.nullable() }).strict() },
} satisfies ExperimentalHostSignals;
