import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposition, parseRange, registerAudioRoute, toPlayable, type PlayableAudio } from "./audio-route";
import { actualMime } from "./mime";
import { RecordingStore } from "./recording-store";
import { migrate } from "./schema";

describe("parseRange", () => {
  it("reads what players send", () => {
    expect(parseRange("bytes=0-1", 100)).toEqual([0, 1]);
    expect(parseRange("bytes=10-", 100)).toEqual([10, 99]);
    expect(parseRange("bytes=-20", 100)).toEqual([80, 99]);
    expect(parseRange("bytes=90-500", 100)).toEqual([90, 99]);
    for (const bad of ["bytes=100-", "bytes=5-2", "bytes=-", "items=0-1", "bytes=0-1,5-6"]) expect(parseRange(bad, 100)).toBeNull();
  });
});

describe("actualMime", () => {
  const webm = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0x9f);
  const mp4 = new TextEncoder().encode("\0\0\0\x1cftypM4A ");
  it("goes by the sound, not by the label bb's phone app puts on it", () => {
    expect(actualMime(webm, "audio/mp4")).toBe("audio/webm");
    expect(actualMime(webm, "audio/webm; codecs=opus")).toBe("audio/webm; codecs=opus");
    expect(actualMime(mp4, "audio/webm")).toBe("audio/mp4");
    expect(actualMime(new TextEncoder().encode("OggS\0"), "audio/mp4")).toBe("audio/ogg");
    expect(actualMime(new Uint8Array(3), "audio/mp4")).toBe("audio/mp4");
  });
});

describe("disposition", () => {
  it("downloads under the name the page asks for, and nothing else fits through it", () => {
    expect(disposition("voice-2026-12-26-1441", "audio/mp4")).toBe('attachment; filename="voice-2026-12-26-1441.m4a"');
    expect(disposition("voice-1", "audio/webm;codecs=opus")).toBe('attachment; filename="voice-1.webm"');
    expect(disposition('../a"b\r\n', "audio/mp4")).toBe('attachment; filename="ab.m4a"');
    expect(disposition("", "audio/mp4")).toBe('attachment; filename="recording.m4a"');
    expect(disposition(undefined, "audio/mp4")).toBe("inline");
  });
});

describe("GET /clip-audio", () => {
  let handler: (c: unknown) => Promise<Response>;
  let store: RecordingStore;
  const convert = vi.fn(async (audio: PlayableAudio): Promise<PlayableAudio> => ({ mime: "audio/mp4", data: Buffer.from(`m4a:${audio.data.toString()}`) }));
  const get = (query: Record<string, string>, range?: string) =>
    handler({ req: { query: (k: string) => query[k], header: (k: string) => (k === "range" ? range : undefined) }, json: (body: unknown, status: number) => new Response(JSON.stringify(body), { status }) });
  beforeEach(() => {
    const db = new Database(":memory:");
    migrate(db);
    store = new RecordingStore(db);
    convert.mockClear();
    registerAudioRoute({ http: { route: (_m: string, _p: string, h: typeof handler) => (handler = h) } } as never, store, convert);
    const id = store.create({ uid: "clip-aaaaaaaa", at: 5_000, day: "2026-12-26", surface: "composer", mime: "audio/webm", model: "m", now: 5_000, delivered: false });
    store.put(id, 0, [Buffer.from("abc"), Buffer.from("def")], 1);
  });

  it("serves the parts a phone's player asks for, converting once", async () => {
    const first = await get({ id: "1" }, "bytes=0-1");
    expect(first.status).toBe(206);
    expect(first.headers.get("content-range")).toBe("bytes 0-1/10");
    expect(first.headers.get("content-type")).toBe("audio/mp4");
    expect(await first.text()).toBe("m4");
    expect(await (await get({ id: "1" }, "bytes=4-")).text()).toBe("abcdef");
    const whole = await get({ id: "1" });
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    expect(await whole.text()).toBe("m4a:abcdef");
    expect(convert).toHaveBeenCalledTimes(1);
    expect((await get({ id: "1" }, "bytes=99-")).status).toBe(416);
  });

  it("downloads under the given name, notices more audio, and answers 404 for none", async () => {
    expect((await get({ id: "1", download: "voice-2026-12-26-1441" })).headers.get("content-disposition")).toBe('attachment; filename="voice-2026-12-26-1441.m4a"');
    store.put(1, 2, [Buffer.from("ghi")], 2);
    expect(await (await get({ id: "1" })).text()).toBe("m4a:abcdefghi");
    expect(convert).toHaveBeenCalledTimes(2);
    expect((await get({ id: "2" })).status).toBe(404);
    expect((await get({})).status).toBe(404);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
describe.skipIf(!hasFfmpeg)("toPlayable", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "lv-play-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("turns a browser's webm into an m4a with its index in front, and leaves junk as it is", async () => {
    const webm = path.join(dir, "a.webm");
    spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=300:duration=2", "-c:a", "libopus", webm]);
    const made = await toPlayable({ mime: "audio/webm", data: readFileSync(webm) });
    expect(made.mime).toBe("audio/mp4");
    expect(made.data.indexOf("moov")).toBeLessThan(made.data.indexOf("mdat"));
    const junk = { mime: "audio/webm", data: Buffer.from("not audio") };
    expect(await toPlayable(junk)).toEqual(junk);
  });
});
