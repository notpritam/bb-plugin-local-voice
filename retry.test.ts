import { describe, expect, it, vi } from "vitest";
import { withRetry } from "./retry";

const o = (extra: Partial<Parameters<typeof withRetry>[1]> = {}) => ({ delaysMs: [1, 1], retryable: () => true, signal: new AbortController().signal, ...extra });

describe("withRetry", () => {
  it("tries again after each delay and returns the first answer", async () => {
    const work = vi.fn().mockRejectedValueOnce(new Error("a")).mockRejectedValueOnce(new Error("b")).mockResolvedValue("text");
    await expect(withRetry(work, o())).resolves.toBe("text");
    expect(work).toHaveBeenCalledTimes(3);
  });
  it("gives up with the last error", async () => {
    const work = vi.fn().mockRejectedValueOnce(new Error("a")).mockRejectedValueOnce(new Error("b")).mockRejectedValue(new Error("c"));
    await expect(withRetry(work, o())).rejects.toThrow("c");
    expect(work).toHaveBeenCalledTimes(3);
  });
  it("does not repeat what cannot succeed, and stops when cancelled", async () => {
    const work = vi.fn().mockRejectedValue(new Error("bad key"));
    await expect(withRetry(work, o({ retryable: () => false }))).rejects.toThrow("bad key");
    expect(work).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const slow = vi.fn().mockRejectedValue(new Error("x"));
    const running = withRetry(slow, o({ delaysMs: [60_000], signal: controller.signal }));
    setTimeout(() => controller.abort(), 5);
    await expect(running).rejects.toThrow();
    expect(slow).toHaveBeenCalledTimes(1);
  });
});
