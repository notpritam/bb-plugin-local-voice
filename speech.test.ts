import { describe, expect, it } from "vitest";
import { SpeechMeter, looksTruncated, meterOf } from "./speech";

function tone(ms: number, amplitude: number): Buffer {
  const out = Buffer.alloc(ms * 32);
  for (let i = 0; i < out.length / 2; i += 1) out.writeInt16LE(Math.round(Math.sin(i / 3) * amplitude), i * 2);
  return out;
}

describe("SpeechMeter", () => {
  it("counts loud stretches over the room's own noise, however the audio is cut up", () => {
    const audio = Buffer.concat([tone(3000, 60), tone(3000, 9000), tone(3000, 60)]);
    const whole = meterOf(audio).speechMs;
    expect(whole).toBeGreaterThanOrEqual(2900);
    expect(whole).toBeLessThanOrEqual(3100);
    const pieces = new SpeechMeter();
    for (let at = 0; at < audio.length; at += 777) pieces.push(audio.subarray(at, at + 777));
    expect(pieces.speechMs).toBe(whole);
  });
  it("hears no speech in silence or steady noise, and knows a dead microphone from a quiet room", () => {
    expect(meterOf(Buffer.alloc(5000 * 32))).toMatchObject({ speechMs: 0, dead: true });
    expect(meterOf(tone(5000, 60))).toMatchObject({ speechMs: 0, dead: false });
    expect(meterOf(Buffer.alloc(500 * 32)).dead).toBe(false); // too short to say
    expect(new SpeechMeter()).toMatchObject({ speechMs: 0, dead: false });
  });
});

describe("looksTruncated", () => {
  it("flags the real failures and passes normal dictation", () => {
    expect(looksTruncated("", 62_000)).toBe(true); // recording 542: a minute of speech, no text
    expect(looksTruncated("x".repeat(74), 41_000)).toBe(true); // recording 565
    expect(looksTruncated("x".repeat(530), 40_000)).toBe(false);
  });
  it("says nothing about a short recording", () => {
    expect(looksTruncated("", 3000)).toBe(false);
    expect(looksTruncated("Yes.", 1200)).toBe(false);
  });
});
