// bb's composer as it drives the bridge, against the real server code.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BB_VOICE_PATH, installComposerBridge } from "./composer-bridge";
import { advance, createOmni, noise, settle, sha, type Omni, type Tab } from "./device.testkit";
import type { Outbox } from "./outbox";

/** Minimal MediaRecorder: addEventListener-based, like the real one bb drives. */
class FakeNativeRecorder extends EventTarget {
  static isTypeSupported = (_m: string) => true;
  state = "inactive";
  mimeType: string;
  constructor(
    readonly stream: MediaStream,
    options?: { mimeType?: string },
  ) {
    super();
    this.mimeType = options?.mimeType ?? "audio/webm";
  }
  start(_timeslice?: number) {
    this.state = "recording";
    this.dispatchEvent(new Event("start"));
  }
  emit(data: Uint8Array<ArrayBuffer>) {
    const event = new Event("dataavailable") as Event & { data: Blob };
    event.data = new Blob([data], { type: this.mimeType });
    this.dispatchEvent(event);
  }
  stop() {
    this.state = "inactive";
    this.dispatchEvent(new Event("stop"));
  }
}
const stream = (video = false) => ({ getAudioTracks: () => [{}], getVideoTracks: () => (video ? [{}] : []), getTracks: () => [] }) as unknown as MediaStream;

let omni: Omni;
let nativeFetch: ReturnType<typeof vi.fn>;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-12-26T06:00:00Z") });
  omni = await createOmni();
  nativeFetch = vi.fn(async () => new Response("native"));
});
afterEach(async () => {
  await omni.close();
  vi.useRealTimers();
});

function open(): { tab: Tab; win: Window & typeof globalThis; bridge: ReturnType<typeof install> } {
  const tab = omni.openTab({ globals: { MediaRecorder: FakeNativeRecorder, fetch: nativeFetch } });
  return { tab, win: tab.win, bridge: install(tab) };
}
const install = (tab: Tab, outbox: Outbox = tab.outbox) => installComposerBridge({ win: tab.win, rpc: tab.rpc, outbox });

/** bb records for a while and keeps the slices, as its hook does. */
async function speak(win: Window & typeof globalThis, ms: number, o: { seed?: number; timeslice?: number } = {}) {
  const Recorder = win.MediaRecorder as unknown as typeof FakeNativeRecorder;
  const recorder = new Recorder(stream(), { mimeType: "audio/webm" });
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  recorder.start(o.timeslice ?? 250);
  for (let at = 0; at < ms; at += 250) {
    chunks.push(noise(2000, (o.seed ?? 1) * 1000 + at));
    recorder.emit(chunks.at(-1)!);
    await advance(250);
  }
  return { recorder, file: () => new File(chunks, "recording.webm", { type: "audio/webm" }), hash: () => sha(Buffer.concat(chunks)) };
}
const post = (win: Window & typeof globalThis, file: File, signal?: AbortSignal) => {
  const form = new FormData();
  form.set("file", file);
  return win.fetch(BB_VOICE_PATH, { method: "POST", body: form, ...(signal === undefined ? {} : { signal }) });
};

describe("bb's composer", () => {
  it("records into the outbox and gets its text back from its own request", async () => {
    const { win, bridge } = open();
    expect(bridge.NativeMediaRecorder).toBe(FakeNativeRecorder);
    const { recorder, file, hash } = await speak(win, 3000);
    expect(await omni.clips()).toMatchObject([{ status: "recording", surface: "composer", audioBytes: 24_000 }]);
    recorder.stop();
    const response = await post(win, file());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ text: "24000 bytes" });
    const [clip] = await omni.clips();
    expect(sha(omni.stored(clip!.id))).toBe(hash());
    expect(nativeFetch).not.toHaveBeenCalled();
    // It reached the user: not offered again.
    await advance(10_000);
    expect(await omni.offers()).toEqual([]);

    await win.fetch("https://bb.local/api/v1/threads", { method: "GET" });
    await win.fetch(BB_VOICE_PATH, { method: "GET" });
    expect(nativeFetch).toHaveBeenCalledTimes(2);
    bridge.uninstall();
    expect(win.MediaRecorder).toBe(FakeNativeRecorder);
    expect(win.fetch).toBe(nativeFetch);
  });

  it("X while recording keeps the audio for a week, but only what bb's composer recorded", async () => {
    const { win } = open();
    (await speak(win, 3000)).recorder.stop();
    await advance(4000);
    expect(await omni.clips()).toMatchObject([{ status: "kept", endReason: "cancelled", audioBytes: 24_000 }]);
    (await speak(win, 3000, { seed: 2, timeslice: 1000 })).recorder.stop(); // somebody else's recorder
    await advance(4000);
    expect(await omni.clips()).toHaveLength(1);
  });

  it("without a network it says where the recording is; Retry later brings the text, and omni has it once", async () => {
    const { tab, win } = open();
    const { recorder, file, hash } = await speak(win, 3000);
    tab.offline();
    recorder.stop();
    const failed = post(win, file());
    await advance(3000);
    expect((await failed).status).toBe(502);
    expect(await (await failed).json()).toEqual({ code: "transcription_failed", message: "Audio saved here. It uploads by itself when the connection is back." });
    tab.online();
    await advance(1000);
    expect(await (await post(win, file())).json()).toEqual({ text: "24000 bytes" });
    const clips = await omni.clips();
    expect(clips).toHaveLength(1);
    expect(sha(omni.stored(clips[0]!.id))).toBe(hash());
  });

  it("a failed transcription names the reason and where the audio is; Retry transcribes again", async () => {
    omni.engine.failure = "ElevenLabs is down.";
    const { win } = open();
    const { recorder, file } = await speak(win, 3000);
    recorder.stop();
    const response = await post(win, file());
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ code: "transcription_failed", message: "Audio saved. ElevenLabs is down." });
    omni.engine.failure = null;
    expect(await (await post(win, file())).json()).toEqual({ text: "24000 bytes" });
    expect(await omni.clips()).toHaveLength(1);
  });

  it("Retry after a page reload finds the recording by its audio, without sending it twice", async () => {
    const first = open();
    const { file } = await speak(first.win, 3000);
    first.tab.kill();
    const { win } = open();
    expect(await (await post(win, file())).json()).toEqual({ text: "24000 bytes" });
    await advance(5000);
    expect(await omni.clips()).toHaveLength(1);
  });

  it("a plugin reload in the middle of a sentence costs nothing", async () => {
    const { tab, win, bridge } = open();
    const { recorder, file, hash } = await speak(win, 2000);
    bridge.uninstall();
    install(tab, tab.newOutbox());
    const last = noise(2000, 99);
    recorder.emit(last);
    recorder.stop();
    const whole = new File([file(), last], "recording.webm", { type: "audio/webm" });
    expect(await (await post(win, whole)).json()).toEqual({ text: "18000 bytes" });
    const clips = await omni.clips();
    expect(clips).toHaveLength(1);
    expect(hash()).not.toBe(sha(omni.stored(clips[0]!.id)));
    expect(sha(omni.stored(clips[0]!.id))).toBe(sha(new Uint8Array(await whole.arrayBuffer())));
  });

  it("X while the text is being made ends bb's request and nothing else", async () => {
    omni.engine.delayMs = 5000;
    const { win } = open();
    const { recorder, file } = await speak(win, 3000);
    recorder.stop();
    const x = new AbortController();
    const pending = post(win, file(), x.signal).catch((error: unknown) => error);
    await settle();
    x.abort();
    expect(await pending).toMatchObject({ name: "AbortError" });
    await advance(20_000);
    expect(await omni.clips()).toMatchObject([{ status: "done", saved: true }]);
    expect(await omni.offers()).toEqual([]);
  });

  it("video recorders are none of its business", async () => {
    const { win } = open();
    const Recorder = win.MediaRecorder as unknown as typeof FakeNativeRecorder;
    const screen = new Recorder(stream(true));
    screen.start(250);
    screen.emit(noise(100, 1));
    screen.stop();
    await advance(5000);
    expect(omni.line.log).toHaveLength(0);
  });
});
