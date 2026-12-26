import { describe, expect, it, vi } from "vitest";
import { claudeRoute } from "./claude-route";

/** bb with a pooler that answers `answer`, or without one. */
function bb(answer?: unknown) {
  const warn = vi.fn();
  const callRpc = vi.fn(async ({ outputSchema }: { outputSchema: { parse(value: unknown): unknown } }) => {
    if (answer instanceof Error) throw answer;
    return outputSchema.parse(answer);
  });
  const experimental_discoverRpc = vi.fn(async () => (answer === undefined ? [] : [{ pluginId: "account-pool", method: "account-pool.v1.route" }]));
  return { bb: { sdk: { plugins: { experimental_discoverRpc, callRpc } }, log: { warn } } as never, warn, callRpc, experimental_discoverRpc };
}

describe("the way to Claude", () => {
  it("is bb's Account Pooler when it can serve Claude", async () => {
    const pool = bb({ kind: "routed", baseUrl: "http://127.0.0.1:1/pool", token: "tok", expiresAt: null });
    expect(await claudeRoute(pool.bb)).toEqual({ baseUrl: "http://127.0.0.1:1/pool", token: "tok" });
    expect(pool.experimental_discoverRpc).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "account-pool", method: "account-pool.v1.route" }));
    expect(pool.callRpc).toHaveBeenCalledWith(expect.objectContaining({ pluginId: "account-pool", method: "account-pool.v1.route", input: { api: "anthropic-messages" } }));
    expect(pool.warn).not.toHaveBeenCalled();
  });

  it("is the host's own login without a pooler, or when none of its accounts can take a request", async () => {
    for (const pool of [bb(), bb({ kind: "unavailable" })]) {
      expect(await claudeRoute(pool.bb)).toBeNull();
      expect(pool.warn).not.toHaveBeenCalled();
    }
  });

  it("is the host's own login when the pooler fails or answers something else, and the log says so", async () => {
    for (const pool of [bb(new Error("plugin_not_running")), bb({ kind: "routed", token: "very-secret" })]) {
      expect(await claudeRoute(pool.bb)).toBeNull();
      expect(pool.warn).toHaveBeenCalledWith(expect.stringContaining("Account Pooler"));
      expect(pool.warn.mock.calls.join()).not.toContain("very-secret");
    }
  });
});
