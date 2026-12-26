// Playback and download: GET /api/v1/plugins/local-voice/http/clip-audio?id=<id>[&download=<file name without extension>]
// The browser's own recording files have no length or index, and an iPhone does
// not play every kind, so they are served as m4a (made once, kept in memory
// for a while) in the byte ranges a phone's player asks for.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { extensionOf } from "./mime.js";
import type { ClipRow, RecordingStore } from "./recording-store.js";

const CACHE_BYTES = 64 * 1024 * 1024;
const CONVERT_MS = 120_000;

export interface PlayableAudio {
  mime: string;
  data: Buffer;
}

function runFfmpeg(args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("ffmpeg", ["-nostdin", "-loglevel", "error", "-y", ...args], { stdio: "ignore" });
    const timer = setTimeout(() => child.kill("SIGKILL"), CONVERT_MS);
    child.on("error", () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

/** Any recording → m4a with its index in front; the original when that is not possible. */
export async function toPlayable(audio: PlayableAudio): Promise<PlayableAudio> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bb-voice-play-"));
  try {
    const source = path.join(dir, "in");
    const target = path.join(dir, "out.m4a");
    await writeFile(source, audio.data, { mode: 0o600 });
    const input = ["-i", source, "-vn", "-map_metadata", "-1"];
    const output = ["-movflags", "+faststart", target];
    // An mp4 already holds AAC: repackaging it loses nothing and takes no time.
    const done = (audio.mime.includes("mp4") && (await runFfmpeg([...input, "-c:a", "copy", ...output]))) || (await runFfmpeg([...input, "-c:a", "aac", "-b:a", "64k", ...output]));
    if (!done) return audio;
    return { mime: "audio/mp4", data: await readFile(target) };
  } catch {
    return audio;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** `bytes=a-b`, `bytes=a-`, `bytes=-n` → [first, last]; null when it cannot be satisfied. */
export function parseRange(header: string, size: number): [number, number] | null {
  const match = /^bytes=(\d*)-(\d*)$/u.exec(header.trim());
  if (match === null || (match[1] === "" && match[2] === "")) return null;
  const [from, to] = match[1] === "" ? [Math.max(0, size - Number(match[2])), size - 1] : [Number(match[1]), match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1)];
  return from <= to && from < size ? [from, to] : null;
}

/** The page names the file, because it knows what time it was where the user is. */
export function disposition(download: string | undefined, mime: string): string {
  if (download === undefined) return "inline";
  return `attachment; filename="${download.replace(/[^\w-]/gu, "") || "recording"}.${extensionOf(mime)}"`;
}

export function registerAudioRoute(bb: Pick<BbPluginApi, "http">, store: RecordingStore, convert: typeof toPlayable = toPlayable): void {
  /** Least recently used first. */
  const cache = new Map<string, Promise<PlayableAudio>>();
  const sizes = new Map<string, number>();

  function playable(clip: ClipRow): Promise<PlayableAudio> | null {
    // A recording that is still growing gets a new entry as it grows.
    const key = `${clip.id}-${clip.audioBytes}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const audio = store.audio(clip.id);
    if (audio === null) return null;
    const made = convert(audio);
    cache.set(key, made);
    void made.then(({ data }) => {
      sizes.set(key, data.length);
      let total = [...sizes.values()].reduce((sum, n) => sum + n, 0);
      for (const old of [...cache.keys()]) {
        if (total <= CACHE_BYTES || old === key) break;
        total -= sizes.get(old) ?? 0;
        cache.delete(old);
        sizes.delete(old);
      }
    });
    return made;
  }

  bb.http.route("GET", "/clip-audio", async (c) => {
    const id = Number.parseInt(c.req.query("id") ?? "", 10);
    const clip = Number.isFinite(id) ? store.clip(id) : null;
    const audio = clip === null ? null : await playable(clip);
    if (clip === null || audio === null) return c.json({ ok: false, error: "no audio for that recording" }, 404);
    const headers: Record<string, string> = {
      "content-type": audio.mime,
      "accept-ranges": "bytes",
      "cache-control": "private, max-age=3600",
      etag: `"${clip.id}-${clip.audioBytes}"`,
      "content-disposition": disposition(c.req.query("download"), audio.mime),
    };
    const range = c.req.header("range");
    if (range === undefined) return new Response(new Uint8Array(audio.data), { status: 200, headers: { ...headers, "content-length": String(audio.data.length) } });
    const span = parseRange(range, audio.data.length);
    if (span === null) return new Response(null, { status: 416, headers: { ...headers, "content-range": `bytes */${audio.data.length}` } });
    const [from, to] = span;
    return new Response(new Uint8Array(audio.data.subarray(from, to + 1)), {
      status: 206,
      headers: { ...headers, "content-length": String(to - from + 1), "content-range": `bytes ${from}-${to}/${audio.data.length}` },
    });
  });
}
