import { describe, expect, it, vi } from "vitest";
import type { SessionResult } from "./stream";
import { WholeSession, type WholeDeps } from "./whole";

/** `seconds` of tone bursts over silence: two thirds of it counts as speech. */
function spoken(seconds: number): Buffer {
  const out = Buffer.alloc(seconds * 32_000);
  for (let i = 0; i < out.length / 2; i += 1) out.writeInt16LE(Math.floor(i / 1600) % 3 === 2 ? 0 : Math.round(Math.sin(i / 3) * 8000), i * 2);
  return out;
}
const long = "This is what was said for the whole ten seconds of the recording, every word of it.";
const heard = (rawText: string): SessionResult => ({ ok: true, text: rawText, rawText, language: "English", durationMs: 10_000, asrMs: 5, polishMs: null, polished: false, translated: false, chunks: 1, model: "scribe_v2" });

function setup(o: Partial<WholeDeps> & { audio?: Buffer } = {}) {
  const stages: [string, string | null][] = [];
  const deps: WholeDeps = {
    engines: ["scribe", "whisper"],
    decode: async (bytes) => bytes,
    scribe: vi.fn(async () => heard(long)),
    whisper: vi.fn(async () => ({ language: "English", text: long })),
    whisperModel: "whisper-large-v3-turbo",
    polish: null,
    translate: false,
    onStage: (engine, why) => stages.push([engine, why]),
    ...o,
  };
  const session = new WholeSession(deps);
  session.append(o.audio ?? spoken(10));
  return { session, deps, stages };
}

describe("WholeSession", () => {
  it("answers from ElevenLabs and leaves Whisper alone when that works", async () => {
    const { session, deps, stages } = setup();
    expect(await session.finish()).toMatchObject({ ok: true, rawText: long, engine: "scribe", model: "scribe_v2" });
    expect(deps.whisper).not.toHaveBeenCalled();
    expect(stages).toEqual([["scribe", null]]);
  });

  it("falls back to Whisper when ElevenLabs fails, and says why", async () => {
    const { session, stages } = setup({ scribe: async () => ({ ok: false, code: "asr_failed", message: "ElevenLabs could not be reached (ENOTFOUND)." }) });
    expect(await session.finish()).toMatchObject({ ok: true, rawText: long, engine: "whisper", model: "whisper-large-v3-turbo" });
    expect(stages).toEqual([["scribe", null], ["whisper", "ElevenLabs could not be reached (ENOTFOUND)."]]);
  });

  it("does not accept a text far too short for the speech: Whisper gets a turn and the fuller one wins", async () => {
    const { session, stages } = setup({ scribe: async () => heard("Okay.") });
    expect(await session.finish()).toMatchObject({ ok: true, rawText: long, engine: "whisper" });
    expect(stages[1]).toEqual(["whisper", "ElevenLabs returned too little text."]);

    const both = setup({ scribe: async () => heard("Okay then."), whisper: async () => ({ language: "English", text: "Okay." }) });
    expect(await both.session.finish()).toMatchObject({ ok: true, rawText: "Okay then.", engine: "scribe", note: expect.stringContaining("looks short") });
  });

  it("fails with the reasons when no engine answers, so the recording can be tried again", async () => {
    const { session } = setup({ scribe: async () => ({ ok: false, code: "asr_failed", message: "ElevenLabs is down (HTTP 503)" }), whisper: async () => Promise.reject(new Error("No Whisper model is on this machine.")) });
    expect(await session.finish()).toMatchObject({ ok: false, code: "asr_failed", message: "ElevenLabs is down (HTTP 503). No Whisper model is on this machine." });
  });

  it("speech without a single recognised word is a failure, not an empty success", async () => {
    const { session } = setup({ scribe: async () => heard(""), whisper: async () => ({ language: null, text: "" }) });
    expect(await session.finish()).toMatchObject({ ok: false, code: "no_words" });
  });

  it("silence never reaches an engine; a dead microphone is reported", async () => {
    const dead = setup({ audio: Buffer.alloc(5 * 32_000) });
    expect(await dead.session.finish()).toMatchObject({ ok: true, text: "", note: expect.stringContaining("Only silence") });
    expect(dead.deps.scribe).not.toHaveBeenCalled();
    const quietRoom = Buffer.alloc(5 * 32_000);
    for (let i = 0; i < quietRoom.length; i += 2) quietRoom.writeInt16LE((i % 7) * 6 - 18, i);
    const quiet = setup({ audio: quietRoom });
    const result = await quiet.session.finish();
    expect(result).toMatchObject({ ok: true, text: "" });
    expect(result).not.toHaveProperty("note");
  });

  it("uses only the engine that was asked for", async () => {
    const { session, deps } = setup({ engines: ["whisper"] });
    expect(await session.finish()).toMatchObject({ ok: true, engine: "whisper" });
    expect(deps.scribe).not.toHaveBeenCalled();
  });

  it("formats Whisper's text, and keeps it as it is when the formatter fails", async () => {
    const formatted = setup({ engines: ["whisper"], polish: async (text) => `${text} (cleaned)` });
    expect(await formatted.session.finish()).toMatchObject({ ok: true, rawText: long, text: `${long} (cleaned)`, polished: true });
    const failing = setup({ engines: ["whisper"], polish: async () => Promise.reject(new Error("no login")) });
    expect(await failing.session.finish()).toMatchObject({ ok: true, text: long, polished: false });
  });

  it("reports a container that cannot be read, and a cancel", async () => {
    const broken = setup({ decode: async () => Promise.reject(new Error("ffmpeg failed: Invalid data")) });
    expect(await broken.session.finish()).toMatchObject({ ok: false, code: "decode_failed", message: "ffmpeg failed: Invalid data" });
    const stopped = setup();
    stopped.session.cancel();
    expect(await stopped.session.finish()).toMatchObject({ ok: false, code: "cancelled" });
  });
});
