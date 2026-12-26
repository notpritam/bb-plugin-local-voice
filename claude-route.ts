// How the host reaches Claude: through bb's Account Pooler when that can serve
// it, otherwise with the host's own Claude Code login.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { ClaudeRoute } from "./contract.js";

const POOLER = "account-pool";
/** What the pooler (bb 0.52 or later) answers other plugins. The address is this machine's own, and bb's primary host runs on it. */
const METHOD = "account-pool.v1.route";
/** Dictation does not wait longer than this for it. */
const PATIENCE_MS = 3000;
const answerSchema = z.union([
  z.object({ kind: z.literal("routed"), baseUrl: z.string().min(1), token: z.string().min(1) }),
  z.object({ kind: z.literal("unavailable") }),
]);

/** Null: there is no pooler, or none of its Claude accounts can take a request. */
export async function claudeRoute(bb: Pick<BbPluginApi, "sdk" | "log">): Promise<ClaudeRoute | null> {
  try {
    const signal = AbortSignal.timeout(PATIENCE_MS);
    const found = await bb.sdk.plugins.experimental_discoverRpc({ pluginId: POOLER, method: METHOD, signal });
    if (found.length === 0) return null;
    const answer = await bb.sdk.plugins.callRpc({ pluginId: POOLER, method: METHOD, input: { api: "anthropic-messages" }, outputSchema: answerSchema, signal });
    return answer.kind === "routed" ? { baseUrl: answer.baseUrl, token: answer.token } : null;
  } catch (error) {
    bb.log.warn(`no answer from bb's Account Pooler, using Claude Code's own login: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
