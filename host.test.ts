import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const transcribeAudio = vi.fn();
vi.mock("./transcribe", async (importOriginal) => {
  const original = await importOriginal<typeof import("./transcribe")>();
  return { ...original, transcribeAudio };
});

// Never a real Claude account in tests: the one-shot call and the warm formatter are fakes.
const askClaude = vi.fn<(rt: unknown, o: { model: string; route: unknown; system: string; prompt: string }) => Promise<string | null>>();
const warm = vi.fn();
let onOutcome: ((problem: { message: string; cause: string } | null) => void) | undefined;
vi.mock("./formatter", async (importOriginal) => {
  const original = await importOriginal<typeof import("./formatter")>();
  class FakeFormatter {
    constructor(o: { onOutcome?: typeof onOutcome }) {
      onOutcome = o.onOutcome;
    }
    warm = warm;
    format = vi.fn(async () => null);
    dispose = vi.fn();
  }
  return { ...original, askClaude, ClaudeFormatter: FakeFormatter };
});

const fakeAsr = vi.fn(async (_wav: Buffer) => ({ language: "Hindi", text: "नमस्ते" }));
const sessionOptions = vi.fn<(config: { sttModel: string; engines: string[] }, o: { live: boolean; onStage?: (engine: "scribe" | "whisper", why: string | null) => void }) => void>();
const fakePolish = vi.fn(async (_text: string, translate: boolean) => (translate ? "Hello." : "नमस्ते।"));
vi.mock("./recording", async (importOriginal) => {
  const original = await importOriginal<typeof import("./recording")>();
  const { RecordingSession } = await import("./stream");
  return {
    ...original,
    createSession: (config: { polish: boolean; translate: boolean; sttModel: string; engines: string[] }, o: { live: boolean }) => {
      sessionOptions(config, o);
      return new RecordingSession({ decode: async (bytes: Buffer) => bytes, asr: fakeAsr, polish: config.polish ? fakePolish : null, translate: config.translate, polishMode: "whole" });
    },
  };
});

const { default: hostEntry } = await import("./host");
const { hostSignals } = await import("./contract");
const { PCM_BYTES_PER_MS } = await import("./stream");

function tone(ms: number): string {
  const pcm = Buffer.alloc(ms * PCM_BYTES_PER_MS);
  for (let i = 0; i < pcm.length / 2; i += 1) pcm.writeInt16LE(Math.round(Math.sin(i / 3) * 8000), i * 2);
  return pcm.toString("base64");
}

let root: string;
let harness: ReturnType<typeof experimental_createHostEntryHarness<typeof hostEntry.contract, typeof hostSignals>>;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "bbw-host-"));
  harness = experimental_createHostEntryHarness(hostEntry, {
    experimental_paths: { dataDir: path.join(root, "data"), tempDir: path.join(root, "tmp") },
  });
  transcribeAudio.mockReset();
  askClaude.mockReset();
  warm.mockClear();
});
afterEach(async () => {
  await harness.experimental_dispose();
  await rm(root, { recursive: true, force: true });
});

const voiceInput = {
  serviceId: "local",
  model: "qwen3-asr",
  audioBase64: "AAAA",
  mimeType: "audio/webm",
  filename: "recording.webm",
  prompt: null,
  timeoutMs: 10_000,
  claude: null,
};
/** The way to Claude, as the server sends it along. */
const route = { baseUrl: "http://pool", token: "tok" };

describe("configure", () => {
  it("persists the config to <dataDir>/config.json", async () => {
    const config = { modelsDir: "/models", threads: 6, translate: false, polish: true, sttModel: "scribe_v2", formatModel: "haiku" };
    await expect(harness.experimental_call("configure", config)).resolves.toEqual({ ok: true });
    expect(JSON.parse(await readFile(path.join(root, "data", "config.json"), "utf8"))).toEqual(config);
  });

  it("still reads a config.json saved by the router version", async () => {
    await mkdir(path.join(root, "data"), { recursive: true });
    await writeFile(path.join(root, "data", "config.json"), JSON.stringify({ modelsDir: "/m", threads: 3, translate: false, polish: true, serverUrl: "http://127.0.0.1:8091", polishModel: "gemma-4-26b", asrModel: "qwen3-asr", claudeProxy: null }));
    transcribeAudio.mockResolvedValue({ ok: true, model: "qwen3-asr", text: "" });
    await harness.experimental_call("ai.voice.transcribe", voiceInput);
    expect(transcribeAudio.mock.calls[0]![1].config).toEqual({ modelsDir: "/m", threads: 3, translate: false, polish: true, sttModel: "scribe_v2", formatModel: "haiku" });
  });
});

describe("setApiKey", () => {
  it("stores the key mode 600 in the data dir and hands it to transcriptions", async () => {
    await expect(harness.experimental_call("setApiKey", { key: " k-secret " })).resolves.toEqual({ ok: true });
    const file = path.join(root, "data", "elevenlabs-api-key");
    expect((await readFile(file, "utf8")).trim()).toBe("k-secret");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    transcribeAudio.mockResolvedValue({ ok: true, model: "scribe_v2", text: "" });
    await harness.experimental_call("ai.voice.transcribe", voiceInput);
    expect(transcribeAudio.mock.calls[0]![1].apiKey).toBe("k-secret");
  });
});

describe("ai.voice.transcribe", () => {
  it("refuses another service id", async () => {
    const result = await harness.experimental_call("ai.voice.transcribe", { ...voiceInput, serviceId: "codex" });
    expect(result).toMatchObject({ ok: false, code: "request_failed" });
    expect(transcribeAudio).not.toHaveBeenCalled();
  });

  it("uses defaults when nothing was configured", async () => {
    transcribeAudio.mockResolvedValue({ ok: true, model: "qwen3-asr", text: "hello" });
    const result = await harness.experimental_call("ai.voice.transcribe", voiceInput);
    expect(result).toEqual({ ok: true, model: "qwen3-asr", text: "hello" });
    const [request, deps] = transcribeAudio.mock.calls[0]!;
    expect(request).toEqual({ model: "qwen3-asr", audioBase64: "AAAA", mimeType: "audio/webm", prompt: null, timeoutMs: 10_000 });
    expect(deps.config).toEqual({ modelsDir: "~/.bb/whisper-models", threads: 12, translate: true, polish: true, sttModel: "scribe_v2", formatModel: "haiku" });
    expect(typeof deps.format).toBe("function");
    expect(warm).toHaveBeenCalledWith({ model: "haiku", translate: true, route: null }); // the formatter boots while Scribe works
    expect(deps.tempRoot).toBe(path.join(root, "tmp"));
    expect(deps.homeDir).toBe(os.homedir());
  });

  it("uses the persisted config on later calls", async () => {
    await harness.experimental_call("configure", { modelsDir: "/m", threads: 2, translate: false, polish: false, sttModel: "scribe_v1", formatModel: "sonnet" });
    transcribeAudio.mockResolvedValue({ ok: true, model: "qwen3-asr", text: "" });
    await harness.experimental_call("ai.voice.transcribe", voiceInput);
    expect(transcribeAudio.mock.calls[0]![1].config).toEqual({ modelsDir: "/m", threads: 2, translate: false, polish: false, sttModel: "scribe_v1", formatModel: "sonnet" });
    expect(transcribeAudio.mock.calls[0]![1].format).toBeNull();
  });

  it("passes failures through unchanged", async () => {
    transcribeAudio.mockResolvedValue({ ok: false, code: "timeout", message: "slow" });
    expect(await harness.experimental_call("ai.voice.transcribe", voiceInput)).toEqual({ ok: false, code: "timeout", message: "slow" });
  });

  it("turns an unexpected throw into request_failed", async () => {
    transcribeAudio.mockRejectedValue(new Error("disk full"));
    expect(await harness.experimental_call("ai.voice.transcribe", voiceInput)).toEqual({
      ok: false,
      code: "request_failed",
      message: "disk full",
    });
  });
});


describe("clip signal", () => {
  it("emits one clip after a successful non-empty transcription", async () => {
    transcribeAudio.mockResolvedValue({
      ok: true,
      model: "qwen3-asr",
      text: "Hello.",
      details: { rawText: "hello", language: "English", polished: true, translated: false, durationMs: 1500, asrMs: 900, polishMs: 400, engine: "scribe" },
    });
    const result = await harness.experimental_call("ai.voice.transcribe", { ...voiceInput, filename: "bb-dock.webm" });
    expect(result).toEqual({ ok: true, model: "qwen3-asr", text: "Hello." }); // details never leak to bb
    const signals = harness.experimental_getSignals();
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      signal: "clip",
      payload: {
        filename: "bb-dock.webm", mimeType: "audio/webm", language: "English", durationMs: 1500, rawText: "hello", text: "Hello.",
        polished: true, translated: false, asrMs: 900, polishMs: 400, engine: "scribe", model: "qwen3-asr",
      },
    });
    expect(typeof (signals[0]!.payload as { at: number }).at).toBe("number");
  });
  it("does not emit for silence or failures", async () => {
    transcribeAudio.mockResolvedValueOnce({
      ok: true, model: "qwen3-asr", text: "",
      details: { rawText: "", language: null, polished: false, translated: false, durationMs: 800, asrMs: null, polishMs: null, engine: "scribe" },
    });
    await harness.experimental_call("ai.voice.transcribe", voiceInput);
    transcribeAudio.mockResolvedValueOnce({ ok: false, code: "timeout", message: "slow" });
    await harness.experimental_call("ai.voice.transcribe", voiceInput);
    expect(harness.experimental_getSignals()).toHaveLength(0);
  });
});

describe("classify", () => {
  it("asks Claude once for the whole batch and tolerates bad labels", async () => {
    askClaude.mockImplementation(async (_rt, o) => {
      expect(o).toMatchObject({ model: "haiku", route });
      expect(o.prompt).toContain("commit and push this");
      expect(o.prompt).toContain("garbage");
      return '{"labels": ["code", "note", "banana"]}';
    });
    const result = await harness.experimental_call("classify", { texts: ["commit and push this", "buy milk", "garbage"], claude: route });
    expect(result).toEqual({ labels: ["code", "note", null] });
    expect(askClaude).toHaveBeenCalledTimes(1);
  });
});

describe("profile", () => {
  it("returns Claude's JSON persona", async () => {
    askClaude.mockResolvedValue(JSON.stringify({ title: "Context Clarifier", description: "You dictate plans.", catchphrase: "commit and push this", peakDescription: "Late nights." }));
    const result = await harness.experimental_call("profile", { sample: ["commit and push this", "refactor the user service"], stats: "Peak: Monday at 9 p.m.", claude: route });
    expect(askClaude).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ route }));
    expect(result).toEqual({ ok: true, title: "Context Clarifier", description: "You dictate plans.", catchphrase: "commit and push this", peakDescription: "Late nights." });
  });
  it("reports failure instead of throwing", async () => {
    askClaude.mockResolvedValue(null);
    expect(await harness.experimental_call("profile", { sample: ["x"], stats: "", claude: null })).toEqual({ ok: false });
  });
});

describe("transcription jobs", () => {
  const id = "clip-0123456789-m1";
  const start = (o: Record<string, unknown> = {}) => harness.experimental_call("recStart", { id, mime: "audio/webm", model: null, live: true, engines: ["scribe", "whisper"], claude: null, ...o } as never);
  const answers = () => harness.experimental_getSignals().filter((s) => s.signal === "rec");

  it("takes slices in and reports the outcome as a `rec` signal", async () => {
    fakeAsr.mockClear();
    await expect(start()).resolves.toEqual({ ok: true });
    await expect(harness.experimental_call("recAppend", { id, data: tone(1000) })).resolves.toEqual({ ok: true });
    await expect(harness.experimental_call("recAppend", { id, data: tone(1000) })).resolves.toEqual({ ok: true });
    await expect(harness.experimental_call("recActive", null)).resolves.toEqual({ ids: [id] });
    await expect(harness.experimental_call("recFinish", { id })).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]!.payload).toMatchObject({
      ok: true, id, engine: "scribe", model: "scribe_v2", language: "Hindi", durationMs: 2000, rawText: "नमस्ते", text: "Hello.", polished: true, translated: true, chunks: 1, note: null,
    });
    expect(fakeAsr).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenCalledWith({ model: "haiku", translate: true, route: null }); // recStart boots the formatter while the user talks
    await vi.waitFor(async () => expect(await harness.experimental_call("recActive", null)).toEqual({ ids: [] }));
  });

  it("passes on what kind of job it is, the engines in order, and the stages", async () => {
    await start({ live: false, engines: ["whisper"], model: "scribe_v1" });
    const [config, options] = sessionOptions.mock.calls.at(-1)!;
    expect(config).toMatchObject({ engines: ["whisper"], sttModel: "scribe_v1" });
    expect(options.live).toBe(false);
    options.onStage?.("whisper", "ElevenLabs is down.");
    await vi.waitFor(() => expect(harness.experimental_getSignals().filter((s) => s.signal === "recStage")).toEqual([expect.objectContaining({ payload: { id, engine: "whisper", why: "ElevenLabs is down." } })]));
  });

  it("takes the way to Claude from the call, keeps it off the disk, and says when Claude did not clean up", async () => {
    await start({ claude: route });
    expect(warm).toHaveBeenCalledWith({ model: "haiku", translate: true, route });
    await harness.experimental_call("configure", { modelsDir: "/m", threads: 2, translate: false, polish: true, sttModel: "scribe_v2", formatModel: "haiku" });
    expect(await readFile(path.join(root, "data", "config.json"), "utf8")).not.toContain("tok");
    onOutcome!({ message: "Claude took too long.", cause: "Claude: timeout" });
    onOutcome!(null);
    await vi.waitFor(() =>
      expect(harness.experimental_getSignals().filter((s) => s.signal === "cleanUp").map((s) => s.payload)).toEqual([{ problem: { message: "Claude took too long.", cause: "Claude: timeout" } }, { problem: null }]),
    );
  });

  it("starts no Claude when the clean-up is off", async () => {
    await harness.experimental_call("configure", { modelsDir: "/m", threads: 2, translate: false, polish: false, sttModel: "scribe_v2", formatModel: "haiku" });
    await start({ claude: route });
    expect(warm).not.toHaveBeenCalled();
  });

  it("takes a long recording in several calls", async () => {
    await start({ live: false });
    const { HOST_SLICE_BYTES } = await import("./contract");
    await expect(harness.experimental_call("recAppend", { id, data: Buffer.alloc(HOST_SLICE_BYTES).toString("base64") })).resolves.toEqual({ ok: true });
    await expect(harness.experimental_call("recAppend", { id, data: Buffer.alloc(HOST_SLICE_BYTES).toString("base64") })).resolves.toEqual({ ok: true });
  });

  it("answers for a job it does not know, and tolerates cancelling one", async () => {
    await expect(harness.experimental_call("recAppend", { id: "nope-000000000", data: "AAAA" })).resolves.toEqual({ ok: false, message: 'No recording "nope-000000000" in progress.' });
    await expect(harness.experimental_call("recFinish", { id: "nope-000000000" })).resolves.toMatchObject({ ok: false });
    await expect(harness.experimental_call("recCancel", { id: "nope-000000000" })).resolves.toEqual({ ok: true });
    await start();
    await expect(harness.experimental_call("recCancel", { id })).resolves.toEqual({ ok: true });
    await expect(harness.experimental_call("recAppend", { id, data: "AAAA" })).resolves.toMatchObject({ ok: false });
  });

  it("reports a failure as a failed `rec` signal", async () => {
    fakeAsr.mockRejectedValueOnce(new Error("ElevenLabs down"));
    await start();
    await harness.experimental_call("recAppend", { id, data: tone(1000) });
    await harness.experimental_call("recFinish", { id });
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]!.payload).toEqual({ ok: false, id, at: expect.any(Number), code: "asr_failed", message: "ElevenLabs down" });
  });
});
