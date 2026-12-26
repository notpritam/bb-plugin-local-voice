import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcError, TextLater, TranscriptionFailed, createRpcTransport, fromBase64, markSeen, newClipUid, textOrRetry, toBase64, waitForText, type RpcTransport } from "./rec-client";

/** An rpc that answers from a script: a value, or an error to throw. */
function scripted(script: Record<string, unknown[]>) {
  const calls: string[] = [];
  const rpc: RpcTransport = {
    call: async (method) => {
      calls.push(method);
      const next = script[method]?.shift();
      if (next instanceof Error) throw next;
      return next as never;
    },
  };
  return { rpc, calls };
}
const done = { status: "done", id: 7, text: "Hello.", note: null };
const failed = { status: "failed", id: 7, message: "Both engines are down." };

describe("createRpcTransport", () => {
  const answer = (status: number, body: unknown) => vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
  it("posts to the plugin and unwraps the answer", async () => {
    const fetchImpl = answer(200, { ok: true, result: { id: 3 } });
    expect(await createRpcTransport("local-voice", fetchImpl as never).call("rec_open", { uid: "x" }, { keepalive: true })).toEqual({ id: 3 });
    expect(fetchImpl).toHaveBeenCalledWith("/api/v1/plugins/local-voice/rpc/rec_open", expect.objectContaining({ method: "POST", body: '{"uid":"x"}', keepalive: true }));
  });
  it("turns bb's errors, and pages that are not JSON at all, into an RpcError", async () => {
    await expect(createRpcTransport("p", answer(400, { ok: false, error: { code: "invalid_input", message: "too large" } }) as never).call("m", null)).rejects.toMatchObject({ code: "invalid_input", message: "too large" });
    const gateway = createRpcTransport("p", answer(502, "<html>Bad gateway</html>") as never).call("m", null);
    await expect(gateway).rejects.toBeInstanceOf(RpcError);
    await expect(gateway).rejects.toMatchObject({ code: "http_502", message: "bb answered 502" });
  });
});

describe("base64 and ids", () => {
  it("survives every byte and more than one step", () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256);
    expect(fromBase64(toBase64(bytes))).toEqual(bytes);
    expect(toBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
  });
  it("makes ids the server accepts", () => {
    expect(newClipUid()).toMatch(/^clip-[a-z0-9]{16}$/);
    expect(newClipUid()).not.toBe(newClipUid());
  });
});

describe("waiting for the text", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("goes on through pending answers and dropped connections", async () => {
    const { rpc, calls } = scripted({ clip_wait: [{ status: "pending" }, new TypeError("Load failed"), new TypeError("Load failed"), done] });
    const text = waitForText(rpc, 7, null);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await text).toEqual({ id: 7, text: "Hello." });
    expect(calls).toHaveLength(4);
  });
  it("takes an answer that is already there", async () => {
    const { rpc, calls } = scripted({});
    expect(await waitForText(rpc, 7, done as never)).toEqual({ id: 7, text: "Hello." });
    expect(calls).toEqual([]);
  });
  it("a dead microphone is worth a message, plain silence is not", async () => {
    const { rpc } = scripted({});
    expect(await waitForText(rpc, 7, { ...done, text: "" } as never)).toEqual({ id: 7, text: "" });
    await expect(waitForText(rpc, 7, { ...done, text: "", note: "Only silence was recorded. Check the microphone." } as never)).rejects.toThrow("Only silence was recorded. Check the microphone.");
  });
  it("gives up on a line that stays dead, and says where the text will be", async () => {
    const { rpc } = scripted({ clip_wait: Array.from({ length: 20 }, () => new TypeError("Load failed")) });
    const result = waitForText(rpc, 7, null).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await result).toBeInstanceOf(TextLater);
  });
  it("transcribes again only what omni gave up on", async () => {
    const again = scripted({ clip_wait: [failed, done], clip_transcribe: [{ ok: true }] });
    expect(await textOrRetry(again.rpc, 7, null)).toEqual({ id: 7, text: "Hello." });
    expect(again.calls).toEqual(["clip_wait", "clip_transcribe", "clip_wait"]);
    const there = scripted({ clip_wait: [done] });
    await textOrRetry(there.rpc, 7, null);
    expect(there.calls).toEqual(["clip_wait"]);
    const gone = scripted({ clip_wait: [failed], clip_transcribe: [{ ok: false, message: "No audio was kept for this recording." }] });
    await expect(textOrRetry(gone.rpc, 7, null)).rejects.toEqual(new TranscriptionFailed("No audio was kept for this recording.", 7));
  });
  it("tells omni that a text was used, through a hiccup or two", async () => {
    const { rpc, calls } = scripted({ rec_seen: [new TypeError("Load failed"), new TypeError("Load failed"), { ok: true }] });
    const seen = markSeen(rpc, 7);
    await vi.advanceTimersByTimeAsync(10_000);
    await seen;
    expect(calls).toHaveLength(3);
  });
});
