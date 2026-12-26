import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

const share = z.object({ key: z.string(), label: z.string(), clips: z.number(), share: z.number() });
export const usageReportSchema = z.object({
  totals: z.object({ words: z.number(), clips: z.number(), durationMs: z.number(), books: z.number() }),
  month: z.object({ words: z.number(), previousWords: z.number(), deltaPct: z.number().nullable() }),
  wpm: z.object({ value: z.number().nullable(), topPercent: z.number().nullable() }),
  fixes: z.object({ edits: z.number(), fillers: z.number(), translated: z.number() }),
  surfaces: z.array(share),
  categories: z.array(share),
  languages: z.array(z.object({ language: z.string(), clips: z.number(), share: z.number() })),
  streak: z.object({ current: z.number(), longest: z.number() }),
  heatmap: z.object({
    start: z.string(),
    weeks: z.number(),
    days: z.array(z.object({ day: z.string(), words: z.number(), level: z.number() })),
  }),
  peak: z.object({ weekday: z.number(), hour: z.number(), label: z.string() }).nullable(),
  generatedAt: z.number(),
});
export type UsageReportDto = z.infer<typeof usageReportSchema>;

export const voiceProfileSchema = z.object({
  generatedAt: z.number(),
  title: z.string(),
  description: z.string(),
  catchphrase: z.string(),
  peakTitle: z.string(),
  peakDescription: z.string(),
  mostUsedWord: z.string().nullable(),
  mostCorrectedWord: z.string().nullable(),
});
export const voiceReportSchema = z.object({
  profile: voiceProfileSchema.nullable(),
  wordsTotal: z.number(),
  wordsUntilNext: z.number(),
  generating: z.boolean(),
});
export type VoiceReportDto = z.infer<typeof voiceReportSchema>;

const rankedMember = z.object({ rank: z.number(), memberId: z.string(), displayName: z.string(), words: z.number(), delta: z.number().nullable() });
export const boardPageSchema = z.object({
  period: z.enum(["week", "all"]),
  total: z.number(),
  offset: z.number(),
  members: z.array(rankedMember),
  me: rankedMember.nullable(),
});
export type BoardPageDto = z.infer<typeof boardPageSchema>;
export const leaderboardStatusSchema = z.object({
  enabled: z.boolean(),
  joined: z.boolean(),
  memberId: z.string().nullable(),
  displayName: z.string(),
  url: z.string(),
  lastReportAt: z.number().nullable(),
  lastError: z.string().nullable(),
});
export type LeaderboardStatusDto = z.infer<typeof leaderboardStatusSchema>;

const inviteRow = z.object({ code: z.string(), label: z.string(), maxUses: z.number(), uses: z.number(), createdAt: z.number(), revokedAt: z.number().nullable() });
const memberOverview = z.object({ memberId: z.string(), displayName: z.string(), createdAt: z.number(), lastSeen: z.number(), inviteCode: z.string().nullable(), days: z.number(), words: z.number() });
const eventRow = z.object({ at: z.number(), kind: z.enum(["join", "report", "leave", "rejected"]), memberId: z.string().nullable(), ipHash: z.string().nullable(), detail: z.string().nullable() });
export const adminOverviewSchema = z.object({
  hosting: z.boolean(),
  maxMembers: z.number(),
  counts: z.object({ members: z.number(), join: z.number(), report: z.number(), leave: z.number(), rejected: z.number() }),
  members: z.array(memberOverview),
  invites: z.array(inviteRow),
  events: z.array(eventRow),
});
export type AdminOverviewDto = z.infer<typeof adminOverviewSchema>;

export const leaderboardRpcContract = defineRpcContract({
  leaderboard_admin_overview: { input: z.null(), output: adminOverviewSchema },
  leaderboard_admin_invite_create: { input: z.object({ label: z.string().min(1).max(60), maxUses: z.number().int().min(1).max(1000) }).strict(), output: z.object({ code: z.string() }).strict() },
  leaderboard_admin_invite_revoke: { input: z.object({ code: z.string().min(1) }).strict(), output: z.object({ ok: z.boolean() }).strict() },
  leaderboard_admin_member_remove: { input: z.object({ memberId: z.string().min(1) }).strict(), output: z.object({ ok: z.boolean() }).strict() },
  leaderboard_status: { input: z.null(), output: leaderboardStatusSchema },
  leaderboard_join: { input: z.null(), output: z.object({ ok: z.boolean(), memberId: z.string().optional(), message: z.string().optional() }).strict() },
  leaderboard_leave: { input: z.null(), output: z.object({ ok: z.boolean(), message: z.string().optional() }).strict() },
  leaderboard_board: { input: z.object({ period: z.enum(["week", "all"]), offset: z.number().int().min(0) }).strict(), output: boardPageSchema },
});

export const insightsRpcContract = defineRpcContract({
  insights_usage: { input: z.null(), output: usageReportSchema },
  insights_clear: { input: z.null(), output: z.object({ ok: z.literal(true) }).strict() },
  insights_voice: { input: z.null(), output: voiceReportSchema },
  insights_regenerate: { input: z.null(), output: z.object({ ok: z.boolean(), message: z.string().optional() }).strict() },
});

// ---- Recordings. The device numbers its slices and keeps them until `rec_close` answers `saved`:
// `through` is how many the server has without a gap, so it is always the number of the slice to send next.
const uid = z.string().regex(/^[a-z0-9-]{8,64}$/u);
const surface = z.enum(["composer", "field", "cli", "other"]);
const mime = z.string().min(1).max(100);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/u);
/** Slices in order, base64 each. The client keeps a request under ~700 KB; the limits only stop nonsense. */
const slices = z.array(z.string().max(8_000_000)).max(20_000);
const seq = z.number().int().nonnegative();
export const engineNameSchema = z.enum(["scribe", "whisper"]);
/** `auto`: ElevenLabs, then Whisper on the server. */
export const modeSchema = z.enum(["auto", "whisper"]);
export type TranscriptionMode = z.infer<typeof modeSchema>;

/** `unknown`: no recording with that id (open it again); `storage_full`: the disk is full; `mismatch`: the audio here differs from the device's. */
const refusal = z.object({ ok: z.literal(false), code: z.enum(["unknown", "storage_full", "mismatch", "busy", "failed"]), message: z.string() }).strict();
export type RefusalDto = z.infer<typeof refusal>;
const ack = z.union([z.object({ ok: z.literal(true) }).strict(), refusal]);
export const clipRowSchema = z.object({
  id: z.number(),
  uid: z.string().nullable(),
  at: z.number(),
  day: z.string(),
  surface,
  language: z.string().nullable(),
  durationMs: z.number(),
  text: z.string(),
  words: z.number(),
  translated: z.boolean(),
  /** The engine whose text is shown, and every engine whose text is kept. */
  engine: z.string(),
  engines: z.array(engineNameSchema),
  status: z.enum(["recording", "transcribing", "done", "failed", "kept"]),
  error: z.string().nullable(),
  note: z.string().nullable(),
  /** While transcribing: the engine at work and what went wrong before it. */
  stage: z.object({ engine: engineNameSchema, why: z.string().nullable() }).strict().nullable(),
  endReason: z.enum(["stopped", "cancelled", "interrupted"]).nullable(),
  /** All of the audio is here. */
  saved: z.boolean(),
  nextTryAt: z.number().nullable(),
  audioBytes: z.number(),
});
export type ClipRowDto = z.infer<typeof clipRowSchema>;
export const recResultSchema = z.union([
  z.object({ status: z.literal("pending") }).strict(),
  z.object({ status: z.literal("done"), id: z.number(), text: z.string(), note: z.string().nullable() }).strict(),
  z.object({ status: z.literal("failed"), id: z.number(), message: z.string() }).strict(),
]);
export type RecResultDto = z.infer<typeof recResultSchema>;
const closed = z.union([
  /** Slices from `through` on are missing: send them and close again. */
  z.object({ ok: z.literal(true), saved: z.literal(false), through: seq }).strict(),
  /** Everything is here and the hash matches: the device may drop its copy. */
  z.object({ ok: z.literal(true), saved: z.literal(true), id: z.number(), result: recResultSchema.nullable() }).strict(),
  refusal,
]);
export type RecCloseDto = z.infer<typeof closed>;
export const offerSchema = z.object({ id: z.number(), uid: z.string(), at: z.number(), durationMs: z.number(), text: z.string() }).strict();
export type OfferDto = z.infer<typeof offerSchema>;
/** Cut off by a crash or a closed tab, and its text is not ready: `nextTryAt` once a try has failed. */
export const makingSchema = z.object({ id: z.number(), uid: z.string(), at: z.number(), nextTryAt: z.number().nullable() }).strict();
export type MakingDto = z.infer<typeof makingSchema>;
const legacyAck = z.union([z.object({ ok: z.literal(true) }).strict(), z.object({ ok: z.literal(false), message: z.string() }).strict()]);
const legacyStarted = z.union([z.object({ ok: z.literal(true), id: z.number() }).strict(), z.object({ ok: z.literal(false), message: z.string() }).strict()]);

export const recordingRpcContract = defineRpcContract({
  /** Start a recording, or pick one up again: safe to repeat. `live`: the user is talking right now. */
  rec_open: {
    input: z.object({ uid, surface, mime, startedAt: z.number().int().nonnegative(), live: z.boolean() }).strict(),
    output: z.union([z.object({ ok: z.literal(true), id: z.number(), through: seq, saved: z.boolean() }).strict(), refusal]),
  },
  /** Slices `seq`, `seq + 1`, …; safe to repeat. Answered once they are in the database. */
  rec_put: {
    input: z.object({ uid, seq, data: slices }).strict(),
    output: z.union([z.object({ ok: z.literal(true), through: seq }).strict(), refusal]),
  },
  /** The recording is over: its last slices, how many there are in all, and the hash of them joined. `wait` holds the answer for the text (or `pending` after ~25 s). Safe to repeat. */
  rec_close: {
    input: z.object({ uid, seq, data: slices, slices: seq, sha256, reason: z.enum(["stopped", "cancelled", "interrupted"]), wait: z.boolean() }).strict(),
    output: closed,
  },
  /** Forget a recording too short to hold a word. */
  rec_drop: { input: z.object({ uid }).strict(), output: ack },
  /** Is this audio here already? */
  rec_find: { input: z.object({ sha256 }).strict(), output: z.object({ clip: z.object({ id: z.number(), uid: z.string().nullable() }).strict().nullable() }).strict() },
  /** The text reached the user. */
  rec_seen: { input: z.object({ id: z.number().int() }).strict(), output: ack },
  /** Texts that never reached the user (the page closed, or a retry finished later), and the recordings that will have one. */
  rec_offers: { input: z.null(), output: z.object({ offers: z.array(offerSchema), making: z.array(makingSchema) }).strict() },
  /** Long-polls up to ~25 s for the outcome; call again on `pending`. */
  clip_wait: { input: z.object({ id: z.number().int() }).strict(), output: recResultSchema },
  /** Transcribe from the kept audio. An engine that already has a text for this clip answers with that, unless `fresh`. */
  clip_transcribe: { input: z.object({ id: z.number().int(), engine: z.enum(["auto", "scribe", "whisper"]), fresh: z.boolean() }).strict(), output: ack },
  clip_delete: { input: z.object({ id: z.number().int() }).strict(), output: ack },
  history_list: {
    input: z.object({ before: z.number().nullable(), limit: z.number().int().min(1).max(200), query: z.string().max(200).nullable() }).strict(),
    output: z.object({ clips: z.array(clipRowSchema), hasMore: z.boolean() }).strict(),
  },
  /** `cleanUpProblem`: why Claude did not clean up the last text, in words for the user. */
  voice_status: { input: z.null(), output: z.object({ server: z.string(), mode: modeSchema, cleanUpProblem: z.string().nullable() }).strict() },
  voice_mode: { input: z.object({ mode: modeSchema }).strict(), output: z.object({ mode: modeSchema }).strict() },

  // What a page from before 1.5 still calls until it reloads.
  rec_start: { input: z.object({ uid, surface, mime }).strict(), output: legacyStarted },
  rec_append: { input: z.object({ uid, seq, data: z.string().max(30_000_000) }).strict(), output: legacyAck },
  rec_finish: {
    input: z.object({ uid, appends: seq.optional(), tail: z.string().max(30_000_000).optional(), wait: z.boolean().optional() }).strict(),
    output: z.union([...legacyAck.options, z.object({ ok: z.literal(true), result: recResultSchema }).strict()]),
  },
  rec_cancel: { input: z.object({ uid }).strict(), output: legacyAck },
  rec_result: { input: z.object({ uid }).strict(), output: recResultSchema },
  rec_transcribe: { input: z.object({ uid, surface, mime, data: z.string().max(80_000_000) }).strict(), output: legacyStarted },
  clip_retry: { input: z.object({ id: z.number().int() }).strict(), output: legacyAck },
});
