import { readdir, readFile, writeFile } from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findLocalModel, parseOutput, transcribeLocally, whisperTimeoutMs } from "./local-whisper";
import type { Runner } from "./transcribe";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "lv-whisper-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));
const signal = new AbortController().signal;
const model = { name: "large-v3-turbo", path: "/m/ggml-large-v3-turbo.bin", vadPath: "/m/ggml-silero-v6.2.0.bin" };

describe("findLocalModel", () => {
  const dirs: Record<string, string[]> = {
    "/home/me/.cache/whisper-models": ["ggml-base.en.bin", "ggml-large-v3-turbo.bin", "ggml-silero-v6.2.0.bin"],
    "/configured": ["ggml-small.bin"],
  };
  const list = async (dir: string) => dirs[dir] ?? Promise.reject(new Error("ENOENT"));
  it("takes the best model it can find, wherever it is, with the voice-activity model", async () => {
    expect(await findLocalModel("/configured", "/home/me", list)).toEqual({ name: "large-v3-turbo", path: "/home/me/.cache/whisper-models/ggml-large-v3-turbo.bin", vadPath: "/home/me/.cache/whisper-models/ggml-silero-v6.2.0.bin" });
  });
  it("is null when there is none", async () => {
    expect(await findLocalModel("~/nothing", "/home/you", list)).toBeNull();
  });
});

describe("transcribeLocally", () => {
  it("runs whisper-cli on the audio and reads its JSON", async () => {
    const run: Runner = vi.fn(async (command, args) => {
      expect(command).toBe("whisper-cli");
      const wav = args[args.indexOf("-f") + 1]!;
      expect((await readFile(wav)).subarray(0, 4).toString()).toBe("RIFF");
      await writeFile(`${args[args.indexOf("-of") + 1]!}.json`, JSON.stringify({ result: { language: "hi" }, transcription: [{ text: " यार" }, { text: " deploy करो" }] }));
      return { code: 0, stdout: "", stderr: "", timedOut: false, missing: false };
    });
    expect(await transcribeLocally(Buffer.alloc(32_000), { model, threads: 4, tempRoot: root, run, signal })).toEqual({ language: "Hindi", text: "यार deploy करो" });
    const args = vi.mocked(run).mock.calls[0]![1];
    expect(args).toContain("--vad-model");
    expect(args[args.indexOf("-t") + 1]).toBe("4");
    expect(await readdir(root)).toEqual([]); // nothing left behind
  });
  it("explains what is missing", async () => {
    const run = (o: Partial<Awaited<ReturnType<Runner>>>): Runner => async () => ({ code: 1, stdout: "", stderr: "", timedOut: false, missing: false, ...o });
    const deps = { threads: 1, tempRoot: root, signal };
    await expect(transcribeLocally(Buffer.alloc(10), { ...deps, model: null, run: run({}) })).rejects.toThrow("No Whisper model");
    await expect(transcribeLocally(Buffer.alloc(10), { ...deps, model, run: run({ missing: true }) })).rejects.toThrow("not installed");
    await expect(transcribeLocally(Buffer.alloc(10), { ...deps, model, run: run({ timedOut: true }) })).rejects.toThrow("in time");
    await expect(transcribeLocally(Buffer.alloc(10), { ...deps, model, run: run({ stderr: "boom: bad model" }) })).rejects.toThrow("bad model");
  });
  it("runs one at a time", async () => {
    let running = 0;
    let most = 0;
    const run: Runner = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      return { code: 0, stdout: "text", stderr: "", timedOut: false, missing: false };
    };
    await Promise.all([1, 2, 3].map(() => transcribeLocally(Buffer.alloc(10), { model, threads: 1, tempRoot: root, run, signal })));
    expect(most).toBe(1);
  });
  it("allows a long recording more time and survives unreadable output", () => {
    expect(whisperTimeoutMs(600_000)).toBeGreaterThan(whisperTimeoutMs(10_000));
    expect(parseOutput("not json", " plain text ")).toEqual({ language: null, text: "plain text" });
  });
});
