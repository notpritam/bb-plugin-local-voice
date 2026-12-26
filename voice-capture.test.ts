import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, createOmni, noise, settle, sha, type Omni } from "./device.testkit";
import { TranscriptionFailed } from "./rec-client";
import { createStreamingRecorder, describeDockFailure, isVoiceSupported, pickMimeType, retryRecording } from "./voice-capture";

describe("pickMimeType", () => {
  it("returns the first supported type in preference order", () => {
    expect(pickMimeType((m) => m === "audio/mp4")).toBe("audio/mp4");
    expect(pickMimeType(() => true)).toBe("audio/webm");
    expect(pickMimeType(() => false)).toBeNull();
  });
});

describe("isVoiceSupported", () => {
  it("needs a secure context, mediaDevices, and MediaRecorder", () => {
    const base = { isSecureContext: true, navigator: { mediaDevices: { getUserMedia: () => {} } }, MediaRecorder: class {} };
    expect(isVoiceSupported(base as unknown as Window)).toBe(true);
    expect(isVoiceSupported({ ...base, isSecureContext: false } as unknown as Window)).toBe(false);
    expect(isVoiceSupported({ ...base, MediaRecorder: undefined } as unknown as Window)).toBe(false);
    expect(isVoiceSupported({ ...base, navigator: {} } as unknown as Window)).toBe(false);
  });
});

describe("describeDockFailure", () => {
  it("offers a retry only when there is a recording to retry", () => {
    expect(describeDockFailure(new TranscriptionFailed("Both engines are down.", 4))).toBe("Audio saved. Both engines are down. Click to try again.");
    expect(describeDockFailure(new TranscriptionFailed("Nothing was recorded.", null))).toBe("Nothing was recorded.");
    expect(describeDockFailure("?")).toBe("Voice transcription failed.");
  });
});

/** A MediaRecorder stand-in: the test hands it the slices. */
class FakeMediaRecorder {
  static isTypeSupported = (m: string) => m === "audio/webm";
  static last: FakeMediaRecorder;
  static broken = false;
  state: "inactive" | "recording" = "inactive";
  mimeType: string;
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  timeslice: number | undefined;
  constructor(
    readonly stream: MediaStream,
    options?: { mimeType?: string },
  ) {
    this.mimeType = options?.mimeType ?? "";
    FakeMediaRecorder.last = this;
  }
  start(timeslice?: number) {
    if (FakeMediaRecorder.broken) throw new Error("NotSupportedError");
    this.state = "recording";
    this.timeslice = timeslice;
  }
  emit(data: Uint8Array<ArrayBuffer>) {
    this.ondataavailable?.({ data: new Blob([data]) });
  }
  stop() {
    this.state = "inactive";
    this.emit(noise(100, 1));
    this.onstop?.();
  }
}

describe("the dock's recorder", () => {
  let omni: Omni;
  let track: { stop: ReturnType<typeof vi.fn> };
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    omni = await createOmni();
    track = { stop: vi.fn() };
    FakeMediaRecorder.broken = false;
  });
  afterEach(async () => {
    await omni.close();
    vi.useRealTimers();
  });
  const record = () => {
    const tab = omni.openTab();
    const stream = { getTracks: () => [track] } as unknown as MediaStream;
    return createStreamingRecorder({ rpc: tab.rpc, outbox: tab.outbox, Recorder: FakeMediaRecorder as unknown as typeof MediaRecorder, getUserMedia: async () => stream });
  };
  async function speak() {
    const parts = [noise(3000, 2), noise(3000, 3)];
    for (const part of parts) {
      FakeMediaRecorder.last.emit(part);
      await advance(1000);
    }
    return Buffer.concat([...parts, noise(100, 1)]);
  }

  it("sends slices as they are made, and the text is offered again until it was used", async () => {
    const recorder = await record();
    expect(FakeMediaRecorder.last).toMatchObject({ timeslice: 250, mimeType: "audio/webm" });
    const audio = await speak();
    expect(await omni.clips()).toMatchObject([{ surface: "field", status: "recording", audioBytes: 6000 }]);
    const { text, used } = await recorder.stop();
    expect(text).toBe("6100 bytes");
    expect(track.stop).toHaveBeenCalled();
    const [clip] = await omni.clips();
    expect(sha(omni.stored(clip!.id))).toBe(sha(audio));
    await advance(10_000);
    expect(await omni.offers()).toMatchObject([{ text: "6100 bytes" }]);
    used();
    await settle();
    expect(await omni.offers()).toEqual([]);
  });

  it("a failed transcription carries the recording, and a retry gets the text", async () => {
    omni.engine.failure = "Both engines are down.";
    const recorder = await record();
    await speak();
    const [clip] = await omni.clips();
    await expect(recorder.stop()).rejects.toMatchObject({ name: "TranscriptionFailed", message: "Both engines are down.", clipId: clip!.id });
    omni.engine.failure = null;
    expect((await retryRecording({ call: omni.call as never }, clip!.id)).text).toBe("6100 bytes");
  });

  it("leaving in the middle keeps the recording and has it transcribed", async () => {
    const recorder = await record();
    await speak();
    recorder.leave();
    await advance(1000);
    expect(track.stop).toHaveBeenCalled();
    expect(await omni.clips()).toMatchObject([{ status: "done", saved: true, text: "6100 bytes" }]);
  });

  it("cancelling a slip of the finger leaves nothing", async () => {
    const recorder = await record();
    recorder.cancel();
    await advance(500);
    expect(track.stop).toHaveBeenCalled();
    expect(await omni.clips()).toEqual([]);
  });

  it("lets go of the microphone when the recorder does not start", async () => {
    FakeMediaRecorder.broken = true;
    await expect(record()).rejects.toThrow("NotSupportedError");
    expect(track.stop).toHaveBeenCalled();
    expect(await omni.clips()).toEqual([]);
  });
});
