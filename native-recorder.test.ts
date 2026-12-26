// The phone app's bridge as bb uses it (packages/mobile-bridge/src/inject.ts), with a
// pretend phone behind it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BB_VOICE_PATH, installComposerBridge } from "./composer-bridge";
import { advance, createOmni, noise, settle, sha, type Omni, type Tab } from "./device.testkit";
import { installNativeRecorder } from "./native-recorder";
import type { Outbox } from "./outbox";

class FakeRecorder {
  static supports: string[];
  static last: FakeRecorder;
  static isTypeSupported = (mime: string) => FakeRecorder.supports.includes(mime);
  state = "inactive";
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  spoken: Uint8Array<ArrayBuffer>[] = [];
  constructor(
    readonly stream: MediaStream,
    readonly options: { mimeType: string },
  ) {
    FakeRecorder.last = this;
  }
  get mimeType() {
    return this.options.mimeType;
  }
  start() {
    this.state = "recording";
  }
  emit(data: Uint8Array<ArrayBuffer>) {
    this.spoken.push(data);
    this.ondataavailable?.({ data: new Blob([data]) });
  }
  stop() {
    this.state = "inactive";
    this.onstop?.();
  }
}

let omni: Omni;
let level: number;
let tracks: { stop: ReturnType<typeof vi.fn> }[];
let getUserMedia: ReturnType<typeof vi.fn>;
/** What the phone's own recorder would hand over. */
let phoneFile: Uint8Array<ArrayBuffer>;
let phoneCalls: string[];

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-12-26T06:00:00Z") });
  omni = await createOmni();
  level = 0.1;
  tracks = [];
  phoneCalls = [];
  phoneFile = noise(5000, 42);
  FakeRecorder.supports = ["audio/webm", "audio/mp4"];
  getUserMedia = vi.fn(async () => {
    const track = { stop: vi.fn() };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => [track], getVideoTracks: () => [] };
  });
});
afterEach(async () => {
  await omni.close();
  vi.useRealTimers();
});

function open() {
  const listeners = new Set<(event: any) => void>();
  const original = vi.fn(async (kind: string, payload: any) => {
    if (kind !== "voice-recording") return `${kind} ok`;
    phoneCalls.push(payload.action);
    return payload.action === "stop" ? Buffer.from(phoneFile).toString("base64") : null;
  });
  const native = {
    request: original as (kind: string, payload: unknown) => Promise<unknown>,
    subscribe: (listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    __receive: (event: unknown) => listeners.forEach((listener) => listener(event)),
  };
  const tab = omni.openTab({
    globals: {
      MediaRecorder: class extends EventTarget {},
      fetch: vi.fn(),
      bb: { native },
      AudioContext: class {
        state = "running";
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) });
        createMediaStreamSource = () => ({ connect: () => undefined });
        resume = async () => undefined;
        close = async () => undefined;
      },
    },
  });
  Object.assign(tab.win.navigator, { mediaDevices: { getUserMedia } });
  const install = (outbox: Outbox) => {
    const bridge = installComposerBridge({ win: tab.win, rpc: tab.rpc, outbox });
    const restore = installNativeRecorder({ win: tab.win, outbox, Recorder: FakeRecorder as unknown as typeof MediaRecorder });
    return () => {
      restore();
      bridge.uninstall();
    };
  };
  return { tab, native, original, install, uninstall: install(tab.outbox) };
}
type Page = ReturnType<typeof open>;

/** bb's startNativeVoiceCapture. */
async function bbStarts({ native }: Page) {
  let shown: number | null = null;
  native.subscribe((event: any) => {
    if (event.type === "voice-level") shown = event.level;
  });
  const starting = native.request("voice-recording", { action: "start" });
  await settle();
  return { starting, level: () => shown };
}
async function speak(ms: number, seed = 1): Promise<void> {
  for (let at = 0; at < ms; at += 250) {
    FakeRecorder.last.emit(noise(2000, seed * 1000 + at));
    await advance(250);
  }
}
/** …and what it does after Stop: decode the file, post it. */
async function bbStops({ native, tab }: Page) {
  const data = (await native.request("voice-recording", { action: "stop" })) as string;
  const bytes = new Uint8Array(Buffer.from(data, "base64"));
  const form = new FormData();
  form.set("file", new File([bytes], "recording.m4a", { type: "audio/mp4" }));
  const response = await tab.win.fetch(BB_VOICE_PATH, { method: "POST", body: form });
  return { hash: sha(bytes), json: await response.json() };
}

describe("on the phone", () => {
  it("records in the page: the audio is on omni while the user speaks, and bb gets its file and its text", async () => {
    const page = open();
    const { starting, level: shown } = await bbStarts(page);
    await starting;
    await speak(4000);
    expect(phoneCalls).toEqual([]);
    expect(await omni.clips()).toMatchObject([{ status: "recording", audioBytes: 32_000 }]);
    expect(shown()).toBeCloseTo(0.1);
    const { hash, json } = await bbStops(page);
    expect(json).toEqual({ text: "32000 bytes" });
    const clips = await omni.clips();
    expect(clips).toHaveLength(1);
    expect(sha(omni.stored(clips[0]!.id))).toBe(hash);
    expect(hash).toBe(sha(Buffer.concat(FakeRecorder.last.spoken)));
    expect(tracks[0]!.stop).toHaveBeenCalled();
  });

  it("records in the format bb's own page recorder uses on the phone, and in MP4 on an older one", async () => {
    const page = open();
    await (await bbStarts(page)).starting;
    await speak(1000);
    await bbStops(page);
    FakeRecorder.supports = ["audio/mp4"];
    await (await bbStarts(page)).starting;
    await speak(1000);
    await bbStops(page);
    expect((await omni.clips()).map((clip) => omni.mime(clip.id)).sort()).toEqual(["audio/mp4", "audio/webm"]);
    expect(phoneCalls).toEqual([]);
  });

  it("the phone closes the app in the middle: everything until then is sent when it is opened again", async () => {
    const page = open();
    await (await bbStarts(page)).starting;
    await speak(2000);
    page.tab.offline();
    await speak(60_000, 2);
    page.tab.kill();
    omni.line.up = true;
    open();
    await advance(2000);
    const clips = await omni.clips();
    expect(clips).toMatchObject([{ status: "done", saved: true, endReason: "interrupted" }]);
    expect(sha(omni.stored(clips[0]!.id))).toBe(sha(Buffer.concat(FakeRecorder.last.spoken)));
  });

  for (const [why, breakIt] of [
    ["the microphone is refused", () => getUserMedia.mockRejectedValue(new Error("NotAllowedError"))],
    ["the page cannot record", () => (FakeRecorder.supports = [])],
    ["the microphone never opens", () => getUserMedia.mockReturnValue(new Promise(() => undefined))],
  ] as const) {
    it(`${why}: the phone's recorder does it, and its file is kept before bb sees it, however long`, async () => {
      breakIt();
      phoneFile = noise(2_700_000, 5); // five minutes: this size used to be refused, and Retry with it
      const page = open();
      const { starting } = await bbStarts(page);
      await advance(6500);
      await starting;
      expect(phoneCalls).toEqual(["start"]);
      const { hash, json } = await bbStops(page);
      expect(json).toEqual({ text: "2700000 bytes" });
      const clips = await omni.clips();
      expect(clips).toHaveLength(1);
      expect(hash).toBe(sha(phoneFile));
      expect(sha(omni.stored(clips[0]!.id))).toBe(hash);
    });
  }

  it("a microphone that is dead for the page: the phone's recorder takes over, and starts at once the next time", async () => {
    level = 0;
    const page = open();
    await (await bbStarts(page)).starting;
    await speak(4000);
    expect(phoneCalls).toEqual(["start"]);
    expect((await bbStops(page)).json).toEqual({ text: "5000 bytes" });
    await (await bbStarts(page)).starting;
    expect(phoneCalls).toEqual(["start", "stop", "start"]);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it("X keeps what was said for a week", async () => {
    const page = open();
    await (await bbStarts(page)).starting;
    await speak(3000);
    expect(await page.native.request("voice-recording", { action: "discard" })).toBeNull();
    await advance(500);
    expect(await omni.clips()).toMatchObject([{ status: "kept", endReason: "cancelled", audioBytes: 24_000 }]);
  });

  it("a plugin reload in the middle: Stop still finds the recording", async () => {
    const page = open();
    await (await bbStarts(page)).starting;
    await speak(2000);
    page.uninstall();
    page.install(page.tab.newOutbox());
    await speak(1000, 2);
    expect((await bbStops(page)).json).toEqual({ text: "24000 bytes" });
    expect(await omni.clips()).toHaveLength(1);
  });

  it("leaves everything else on the bridge alone, and lets go of it", async () => {
    const page = open();
    expect(await page.native.request("share", { url: "x" })).toBe("share ok");
    page.uninstall();
    expect(page.native.request).toBe(page.original);
    installNativeRecorder({ win: {} as never, outbox: page.tab.outbox, Recorder: FakeRecorder as never })(); // no phone here
  });
});
