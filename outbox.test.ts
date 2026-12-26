// The device's half of a recording against the real server code, with a line that
// fails in every way a phone's does. Time is pretended, the rest is not.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, createOmni, noise, settle, sha, type Omni } from "./device.testkit";
import type { DeviceStore } from "./device-store";
import { createMemoryStore } from "./device-store";
import type { Recording } from "./outbox";
import { TextLater, TranscriptionFailed } from "./rec-client";

let omni: Omni;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-12-26T06:00:00Z") });
  omni = await createOmni();
});
afterEach(async () => {
  await omni.close();
  vi.useRealTimers();
});

/** Talk for a while: a slice every 250 ms, 2 KB each, like the composer's recorder. */
async function talk(recording: Recording, ms: number, seed = 1): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < ms; at += 250) {
    const slice = noise(2000, seed * 100_000 + at);
    parts.push(slice);
    recording.append(new Blob([slice]));
    await advance(250);
  }
  return new Uint8Array(Buffer.concat(parts));
}
const watch = <T,>(promise: Promise<T>) => {
  const state = { value: undefined as T | undefined, error: undefined as unknown, settled: false };
  promise.then((value) => Object.assign(state, { value, settled: true }), (error: unknown) => Object.assign(state, { error, settled: true }));
  return state;
};
const start = (tab = omni.openTab()) => ({ tab, recording: tab.outbox.record("composer", "audio/webm;codecs=opus") });

describe("on a good line", () => {
  it("stores every slice on omni while the user speaks, and Stop is one call that brings the text", async () => {
    const { tab, recording } = start();
    const audio = await talk(recording, 3000);
    const [clip] = await omni.clips();
    expect(clip).toMatchObject({ status: "recording", audioBytes: audio.length });
    recording.stop();
    const calls = omni.line.log.length;
    await expect(recording.finish()).resolves.toEqual({ id: clip!.id, text: `${audio.length} bytes` });
    expect(omni.methods().slice(calls)).toEqual(["rec_close"]);
    expect(sha(omni.stored(clip!.id))).toBe(sha(audio));
    // Only now is the device's copy gone.
    await settle();
    expect(await tab.store.list()).toEqual([]);
    expect(await omni.clips()).toMatchObject([{ status: "done", saved: true, endReason: "stopped" }]);
  });

  it("keeps the copy on the device until omni has confirmed all of it", async () => {
    const { tab, recording } = start();
    const audio = await talk(recording, 2000);
    expect(await tab.store.list()).toMatchObject([{ uid: recording.uid, slices: 8, bytes: audio.length, ended: null }]);
    expect(sha(Buffer.concat(await tab.store.slices(recording.uid)))).toBe(sha(audio));
    omni.line.intercept = (method) => (method === "rec_close" ? { ok: false, code: "failed", message: "no" } : null);
    recording.stop();
    recording.close();
    await advance(3000);
    expect(await tab.store.slices(recording.uid)).toHaveLength(8);
    omni.line.intercept = null;
    await advance(5000);
    expect(await tab.store.list()).toEqual([]);
  });

  it("Stop does not wait for a small upload that is still on its way", async () => {
    const { recording } = start();
    const audio = await talk(recording, 1000);
    omni.line.intercept = (method) => (method === "rec_put" ? new Promise(() => undefined) : null); // this one hangs
    recording.append(new Blob([noise(2000, 9)]));
    await settle();
    recording.stop();
    const before = Date.now();
    const { text } = await recording.finish();
    expect(text).toBe(`${audio.length + 2000} bytes`);
    expect(Date.now() - before).toBe(0);
  });

  it("sends a long recording in pieces that grow with the line, none of them large", async () => {
    const { tab } = start();
    const audio = noise(3_000_000, 3);
    const recording = await tab.outbox.take({ data: audio, mime: "audio/mp4", surface: "composer" });
    const { id } = await recording.finish();
    expect(sha(omni.stored(id))).toBe(sha(audio));
    const sizes = omni.line.log.map((l) => l.bytes);
    expect(Math.max(...sizes)).toBeLessThan(720_000);
    expect(sizes.length).toBeLessThan(16);
  });
});

describe("when the network goes away", () => {
  it("records on, and sends the rest the moment it is back", async () => {
    const { tab, recording } = start();
    const first = await talk(recording, 2000, 1);
    tab.offline();
    const second = await talk(recording, 60_000, 2);
    expect(tab.outbox.items()).toMatchObject([{ state: "waiting", bytes: first.length + second.length, sentBytes: first.length }]);
    tab.online();
    await advance(500);
    expect(tab.outbox.items()).toMatchObject([{ state: "recording", sentBytes: first.length + second.length }]);
    const third = await talk(recording, 1000, 3);
    recording.stop();
    const { id } = await recording.finish();
    expect(sha(omni.stored(id))).toBe(sha(Buffer.concat([first, second, third])));
  });

  it("Stop without a network says where the recording is, within a few seconds, and it goes up by itself later", async () => {
    const { tab, recording } = start();
    const audio = await talk(recording, 4000);
    tab.offline();
    const more = await talk(recording, 90_000, 2); // long enough for the pauses between tries to grow
    recording.stop();
    const result = watch(recording.finish());
    await advance(3000);
    expect(result.error).toBeInstanceOf(TextLater);
    expect((result.error as Error).message).toBe("Audio saved here. It uploads by itself when the connection is back.");
    expect(await tab.store.slices(recording.uid)).toHaveLength(16 + 360);
    tab.online();
    await advance(2000);
    const [clip] = await omni.clips();
    expect(clip).toMatchObject({ status: "done", saved: true, endReason: "stopped" });
    expect(sha(omni.stored(clip!.id))).toBe(sha(Buffer.concat([audio, more])));
    // bb's Retry button asks the same recording again and gets the text at once.
    expect(await recording.finish()).toEqual({ id: clip!.id, text: `${audio.length + more.length} bytes` });
  });

  it("a connection that dies without a word is noticed in seconds, not minutes", async () => {
    const { tab, recording } = start();
    await talk(recording, 3000);
    omni.line.dead = true;
    recording.stop();
    const result = watch(recording.finish());
    await advance(12_000);
    expect(result.error).toBeInstanceOf(TextLater);
    tab.online();
    await advance(1000);
    expect(await omni.clips()).toMatchObject([{ status: "done", saved: true }]);
  });

  it("a slow transcription on a line that works is waited for", async () => {
    omni.engine.delayMs = 70_000;
    const { recording } = start();
    const audio = await talk(recording, 3000);
    recording.stop();
    const result = watch(recording.finish());
    await advance(60_000);
    expect(result.settled).toBe(false);
    await advance(15_000);
    expect(result.value).toMatchObject({ text: `${audio.length} bytes` });
  });

  it("lost replies and lost requests change nothing: every slice is there once", async () => {
    const { recording } = start();
    const parts: Uint8Array[] = [];
    for (let i = 0; i < 12; i += 1) {
      omni.line.loseReplies = i % 3 === 0 ? 1 : 0;
      omni.line.up = i % 4 !== 1;
      parts.push(await talk(recording, 1500, i + 1));
    }
    omni.line.up = true;
    omni.line.loseReplies = 1; // the answer to the closing call, too
    recording.stop();
    const result = watch(recording.finish());
    await advance(20_000);
    expect(result.value).toBeDefined();
    const clips = await omni.clips();
    expect(clips).toHaveLength(1);
    expect(sha(omni.stored(clips[0]!.id))).toBe(sha(Buffer.concat(parts)));
  });

  it("gets the last words out when the page goes, within what a browser still sends", async () => {
    for (const [size, flushed] of [[2000, 1], [100_000, 0]] as const) {
      const { tab, recording } = start();
      await talk(recording, 1000);
      omni.line.intercept = (method) => (method === "rec_put" ? new Promise(() => undefined) : null); // the usual way hangs
      recording.append(new Blob([noise(size, 5)]));
      await settle();
      omni.line.intercept = null;
      omni.line.log.length = 0;
      tab.win.dispatchEvent(new Event("pagehide"));
      tab.kill();
      await settle();
      expect(omni.line.log.filter((l) => l.keepalive)).toHaveLength(flushed);
      expect(omni.line.log.every((l) => l.bytes < 64 * 1024)).toBe(true);
      expect(Math.max(...(await omni.clips()).map((clip) => clip.audioBytes))).toBe(8000 + 2000);
    }
  });
});

describe("when omni has something against it", () => {
  it("a full disk: says so, keeps the recording here, and goes on when there is room", async () => {
    const { tab, recording } = start();
    const audio = await talk(recording, 2000);
    omni.line.intercept = (method) => (method === "rec_put" || method === "rec_close" ? { ok: false, code: "storage_full", message: "omni's disk is full." } : null);
    recording.stop();
    const result = watch(recording.finish());
    await advance(10_000);
    expect((result.error as Error).message).toBe("Audio saved here. omni's disk is full.");
    expect(tab.outbox.items()).toMatchObject([{ state: "waiting", trouble: "omni's disk is full." }]);
    omni.line.intercept = null;
    await advance(31_000);
    const [clip] = await omni.clips();
    expect(sha(omni.stored(clip!.id))).toBe(sha(audio));
    expect(tab.outbox.items()).toEqual([]);
  });

  it("a recording omni no longer knows is sent again from the start", async () => {
    const { recording } = start();
    const first = await talk(recording, 2000);
    await omni.call("clip_delete", { id: (await omni.clips())[0]!.id });
    const second = await talk(recording, 1000, 2);
    recording.stop();
    const { id } = await recording.finish();
    expect(sha(omni.stored(id))).toBe(sha(Buffer.concat([first, second])));
  });

  it("audio on omni that differs from the device's is left alone, and the recording goes up under a new id", async () => {
    const { recording } = start();
    await talk(recording, 1000);
    omni.damage((await omni.clips())[0]!.id);
    recording.stop();
    const result = watch(recording.finish());
    await advance(3000);
    expect(result.value).toBeDefined();
    const clips = await omni.clips();
    expect(clips).toHaveLength(2);
    expect(sha(omni.stored(result.value!.id))).toBe(sha(recording.audio));
  });

  it("a failed transcription is reported with its recording, and asking again transcribes again", async () => {
    omni.engine.failure = "ElevenLabs is down, and Whisper too.";
    const { tab, recording } = start();
    const audio = await talk(recording, 2000);
    recording.stop();
    const failure = await recording.finish().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TranscriptionFailed);
    const [clip] = await omni.clips();
    expect(failure).toMatchObject({ message: "ElevenLabs is down, and Whisper too.", clipId: clip!.id });
    expect(clip).toMatchObject({ status: "failed", saved: true, audioBytes: audio.length });
    await settle();
    expect(await tab.store.list()).toEqual([]); // omni has it
    omni.engine.failure = null;
    expect(await recording.finish()).toEqual({ id: clip!.id, text: `${audio.length} bytes` });
  });
});

describe("what the user does with it", () => {
  it("a slip of the finger leaves nothing behind", async () => {
    const { tab, recording } = start();
    await talk(recording, 500);
    recording.stop();
    recording.expectClaim(3000);
    await advance(3500);
    expect(await omni.clips()).toEqual([]);
    expect(await tab.store.list()).toEqual([]);
    await expect(recording.finish()).rejects.toThrow("Nothing was recorded.");
  });

  it("pressing X keeps the audio on omni without transcribing it, and it can still be asked for", async () => {
    const { recording } = start();
    const audio = await talk(recording, 5000);
    recording.stop();
    recording.expectClaim(3000);
    await advance(3500);
    expect(await omni.clips()).toMatchObject([{ status: "kept", saved: true, endReason: "cancelled", audioBytes: audio.length }]);
    expect(omni.engine.heard).toHaveLength(0);
    expect((await recording.finish()).text).toBe(`${audio.length} bytes`);
  });

  it("X while the text is being made: nothing is offered later, the recording stays", async () => {
    omni.engine.delayMs = 5000;
    const { recording } = start();
    await talk(recording, 3000);
    recording.stop();
    const x = new AbortController();
    const result = watch(recording.finish(x.signal));
    await advance(1000);
    x.abort();
    await advance(20_000);
    expect(result.error).toMatchObject({ name: "AbortError" });
    expect(await omni.clips()).toMatchObject([{ status: "done", saved: true }]);
    expect(await omni.offers()).toEqual([]);
  });

  it("finds bb's request by its size, whichever outbox made the recording", async () => {
    const { tab, recording } = start();
    const audio = await talk(recording, 2000);
    recording.stop();
    const afterReload = tab.newOutbox();
    expect(await afterReload.claim(audio.length)).toBe(recording);
    expect(await afterReload.claim(audio.length + 1)).toBeNull();
  });

  it("the text of a file omni has already comes without sending it again", async () => {
    const { tab, recording } = start();
    const audio = await talk(recording, 2000);
    recording.stop();
    const { id } = await recording.finish();
    const calls = omni.line.log.length;
    expect(await tab.outbox.transcribe({ data: audio, mime: "audio/webm", surface: "composer" })).toMatchObject({ id });
    expect(omni.methods().slice(calls)).toEqual(["rec_find", "clip_wait"]);
  });

  it("knows who is looking after a recording: the user, bb's composer, or nobody", async () => {
    const { tab, recording } = start();
    const attended = () => tab.outbox.items().map((item) => item.attended);
    await talk(recording, 1000);
    expect(attended()).toEqual([true]);
    tab.offline();
    recording.stop();
    recording.expectClaim(3000);
    expect(attended()).toEqual([true]);
    const result = watch((await tab.outbox.claim(recording.size))!.finish());
    await advance(500);
    expect(attended()).toEqual([true]);
    await advance(4000);
    expect(result.error).toBeInstanceOf(TextLater);
    expect(attended()).toEqual([false]);

    const other = tab.outbox.record("field", "audio/webm");
    await talk(other, 1000);
    expect(await Promise.all([recording, other].map((r) => tab.outbox.shownByBb(r.remoteUid)))).toEqual([true, false]);
    // bb's row with the Retry button is still there after a reload, and so is this.
    tab.kill();
    const next = omni.openTab();
    expect(await Promise.all([recording, other].map((r) => next.outbox.shownByBb(r.remoteUid)))).toEqual([true, false]);
  });
});

describe("a browser that does not store", () => {
  it("or whose storage hangs: the text comes all the same", async () => {
    const never = () => new Promise<never>(() => undefined);
    const tab = omni.openTab({ store: { save: never, list: never, slices: never, remove: never, isTaken: never, markTaken: never } });
    const { recording } = start(tab);
    const audio = await talk(recording, 2000);
    recording.stop();
    expect((await recording.finish()).text).toBe(`${audio.length} bytes`);
    const file = watch(tab.outbox.take({ data: noise(5000, 8), mime: "audio/mp4", surface: "composer" }).then((r) => r.finish()));
    await advance(2500);
    expect(file.value).toMatchObject({ text: "5000 bytes" });
    const claimed = watch(tab.outbox.claim(1));
    await advance(2500);
    expect(claimed.value).toBeNull();
  });

  const failing = (works: () => boolean): DeviceStore => {
    const real = createMemoryStore();
    return { ...real, save: async (r, s) => (works() ? real.save(r, s) : Promise.reject(new Error("QuotaExceededError"))) };
  };
  it("still sends as it records, and says to keep bb open when it cannot", async () => {
    const tab = omni.openTab({ store: failing(() => false) });
    const { recording } = start(tab);
    await talk(recording, 1000);
    tab.offline();
    const audio = await talk(recording, 2000);
    recording.stop();
    const result = watch(recording.finish());
    await advance(3000);
    expect((result.error as Error).message).toBe("No connection. Keep bb open: this browser could not store the recording.");
    tab.online();
    await advance(1000);
    expect(await omni.clips()).toMatchObject([{ saved: true, audioBytes: 8000 + audio.length }]);
  });
  it("one failed write does not leave a hole", async () => {
    let n = 0;
    const tab = omni.openTab({ store: failing(() => ++n % 3 !== 0) });
    const { recording } = start(tab);
    const audio = await talk(recording, 3000);
    recording.append(new Blob([noise(2000, 77)]));
    await settle();
    expect(sha(Buffer.concat(await tab.store.slices(recording.uid)))).toBe(sha(Buffer.concat([audio, noise(2000, 77)])));
  });
});
