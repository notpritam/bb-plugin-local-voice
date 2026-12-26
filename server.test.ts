import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
const lbFetchMock = vi.fn<typeof fetch>();
vi.mock("./insights/lb-client", async (importOriginal) => {
  const original = await importOriginal<typeof import("./insights/lb-client")>();
  return { ...original, lbFetch: (...args: Parameters<typeof fetch>) => lbFetchMock(...args) };
});
import plugin from "./server";

function makeHost(overrides: { primaryHostId?: string | null; claude?: { baseUrl: string; token: string } } = {}) {
  const callHostRpc = vi.fn(async (_call: { method: string }) => ({ ok: true }) as unknown);
  const { bb, harness } = createFakePluginHost({
    pluginId: "local-voice",
    experimental_hostEntry: true,
    sdk: {
      system: {
        config: async () => ({
          primaryHostId: overrides.primaryHostId === undefined ? "host-1" : overrides.primaryHostId,
        }),
      },
      // bb's Account Pooler, when there is one.
      plugins: {
        experimental_discoverRpc: async () => (overrides.claude === undefined ? [] : [{ pluginId: "account-pool" }]) as never,
        callRpc: async () => ({ kind: "routed", ...overrides.claude }) as never,
      },
    },
    experimental_callHostRpc: callHostRpc,
  });
  return { bb, harness, callHostRpc };
}

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

describe("server", () => {
  it("registers the whisper voice service", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    expect(harness.inspection.registrations.aiServiceRegistrations).toEqual([
      { id: "local", displayName: "Local Voice (ElevenLabs Scribe + Claude formatting)", transcribe: expect.any(Function) },
    ]);
  });

  it("transcribes recorded bytes on the primary host with the configured model", async () => {
    const { bb, harness, callHostRpc } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.setSettings({ sttModel: "scribe_v1" });
    callHostRpc.mockImplementation(async ({ method }) => method === "ai.voice.transcribe" ? { ok: true, model: "scribe_v1", text: "Hello." } : { ok: true });
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const controller = new AbortController();
    expect(service.complete).toBeUndefined();
    await expect(service.transcribe!(new File(["audio bytes"], "clip.webm", { type: "audio/webm" }), { signal: controller.signal, hint: "Omni" })).resolves.toBe("Hello.");
    expect(harness.inspection.experimental_hostRpcCalls.find((call) => call.method === "ai.voice.transcribe")).toMatchObject({
      hostId: "host-1", input: { serviceId: "local", model: "scribe_v1", audioBase64: Buffer.from("audio bytes").toString("base64"), mimeType: "audio/webm", filename: "clip.webm", prompt: "Omni", timeoutMs: 10000 },
    });
  });

  it("rejects transcription failures instead of returning empty success", async () => {
    const { bb, harness, callHostRpc } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    callHostRpc.mockImplementation(async () => ({ ok: false, code: "timeout", message: "speech timed out" }));
    await expect(harness.inspection.registrations.aiServiceRegistrations[0]!.transcribe!(new File(["audio"], "clip.webm"), { signal: new AbortController().signal, hint: null })).rejects.toThrow("speech timed out");
  });

  it("rejects transcription when there is no primary host", async () => {
    const { bb, harness, callHostRpc } = makeHost({ primaryHostId: null });
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await expect(harness.inspection.registrations.aiServiceRegistrations[0]!.transcribe!(new File(["audio"], "clip.webm"), { signal: new AbortController().signal, hint: null })).rejects.toThrow("no primary host");
    expect(callHostRpc).not.toHaveBeenCalled();
  });

  it("pushes the default config to the primary host when the sync service starts", async () => {
    const { bb, harness, callHostRpc } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    const service = harness.behavior.runService("config-sync");
    await vi.waitFor(() => expect(callHostRpc).toHaveBeenCalledTimes(1));
    expect(harness.inspection.experimental_hostRpcCalls[0]).toMatchObject({
      method: "configure",
      hostId: "host-1",
      input: { modelsDir: "~/.bb/whisper-models", threads: 12, translate: true, polish: true, sttModel: "scribe_v2", formatModel: "haiku" },
    });
    // No key in the settings: nothing but the config goes over.
    expect(harness.inspection.experimental_hostRpcCalls.map((c) => c.method)).toEqual(["configure"]);
    service.controller.abort();
    await service.done;
  });

  it("pushes the ElevenLabs key on its own call and never logs it", async () => {
    const { bb, harness, callHostRpc } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.setSettings({ elevenlabsApiKey: " sk-very-secret " });
    await vi.waitFor(() => expect(harness.inspection.experimental_hostRpcCalls.some((c) => c.method === "setApiKey")).toBe(true));
    expect(callHostRpc).toHaveBeenCalled();
    const call = harness.inspection.experimental_hostRpcCalls.find((c) => c.method === "setApiKey")!;
    expect(call.input).toEqual({ key: "sk-very-secret" });
    const configure = harness.inspection.experimental_hostRpcCalls.find((c) => c.method === "configure")!;
    expect(JSON.stringify(configure.input)).not.toContain("sk-very-secret");
    expect(harness.inspection.logEntries.some((e) => e.message.includes("sk-very-secret"))).toBe(false);
  });

  it("re-pushes when a setting changes, parsing threads and modelsDir", async () => {
    const { bb, harness, callHostRpc } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.setSettings({ threads: "6", modelsDir: " /opt/models ", translate: false, polish: false, sttModel: " scribe_v1 ", formatModel: " sonnet " });
    await vi.waitFor(() => expect(callHostRpc).toHaveBeenCalled());
    expect(harness.inspection.experimental_hostRpcCalls.at(-1)).toMatchObject({
      method: "configure",
      input: { modelsDir: "/opt/models", threads: 6, translate: false, polish: false, sttModel: "scribe_v1", formatModel: "sonnet" },
    });
  });

  it("logs and skips the push when there is no primary host", async () => {
    const { bb, harness, callHostRpc } = makeHost({ primaryHostId: null });
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    const service = harness.behavior.runService("config-sync");
    await vi.waitFor(() =>
      expect(harness.inspection.logEntries.some((e) => e.message.includes("no primary host"))).toBe(true),
    );
    service.controller.abort();
    await service.done;
    expect(callHostRpc).not.toHaveBeenCalled();
  });
});

const clipPayload = {
  at: Date.now(), filename: "bb-dock.webm", mimeType: "audio/webm", language: "English", durationMs: 4000,
  rawText: "um commit and push this", text: "Commit and push this.", polished: true, translated: false, asrMs: 800, polishMs: 300,
  engine: "llama" as const, model: "qwen3-asr",
};

describe("insights", () => {
  it("records a clip from the host signal and publishes voice-clip", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", clipPayload);
    const report = await harness.behavior.callRpc("insights_usage", null);
    expect(report).toMatchObject({
      totals: { words: 4, clips: 1 },
      fixes: { edits: 1, fillers: 1 },
      surfaces: expect.arrayContaining([expect.objectContaining({ key: "field", clips: 1 })]),
    });
    expect(harness.inspection.realtimeSignals.at(-1)).toMatchObject({ channel: "voice-clip", payload: { words: 4 } });
  });

  it("ignores empty clips", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", { ...clipPayload, text: " " });
    expect(await harness.behavior.callRpc("insights_usage", null)).toMatchObject({ totals: { clips: 0 } });
  });

  it("classify schedule labels pending clips through the host", async () => {
    const { bb, harness, callHostRpc } = makeHost();
    callHostRpc.mockImplementation(async ({ method }) => (method === "classify" ? { labels: ["code"] } : { ok: true }));
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", clipPayload);
    await harness.behavior.runSchedule("classify");
    expect(harness.inspection.experimental_hostRpcCalls.at(-1)).toMatchObject({ method: "classify", input: { texts: ["Commit and push this."] } });
    const report = await harness.behavior.callRpc("insights_usage", null);
    expect(report).toMatchObject({ categories: expect.arrayContaining([expect.objectContaining({ key: "code", clips: 1 })]) });
  });

  it("insights_clear wipes clips", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", clipPayload);
    expect(await harness.behavior.callRpc("insights_clear", null)).toEqual({ ok: true });
    expect(await harness.behavior.callRpc("insights_usage", null)).toMatchObject({ totals: { clips: 0 } });
  });
});

describe("voice profile", () => {
  const persona = { ok: true, title: "Context Clarifier", description: "You dictate plans.", catchphrase: "commit and push this", peakDescription: "Late nights." };
  async function seeded(words: number) {
    const { bb, harness, callHostRpc } = makeHost();
    callHostRpc.mockImplementation(async ({ method }) => (method === "profile" ? persona : method === "classify" ? { labels: [] } : { ok: true }));
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    const text = Array.from({ length: words }, (_, i) => `word${i}`).join(" ");
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", { ...clipPayload, rawText: `um ${text}`, text });
    return { harness, callHostRpc };
  }

  it("reports no profile and the words still needed", async () => {
    const { harness } = await seeded(50);
    expect(await harness.behavior.callRpc("insights_voice", null)).toMatchObject({ profile: null, wordsTotal: 50, wordsUntilNext: 150 });
  });

  it("generates the first profile once 200 words exist and computes local words", async () => {
    const { harness, callHostRpc } = await seeded(220);
    await harness.behavior.runSchedule("profile");
    expect(callHostRpc.mock.calls.some(([call]) => call.method === "profile")).toBe(true);
    const voice = await harness.behavior.callRpc("insights_voice", null);
    expect(voice).toMatchObject({ profile: { title: "Context Clarifier", catchphrase: "commit and push this", mostCorrectedWord: "um" }, wordsTotal: 220, wordsUntilNext: 2000 });
    expect(harness.inspection.realtimeSignals.some((s) => s.channel === "voice-profile")).toBe(true);
  });

  it("regenerate forces a new profile", async () => {
    const { harness, callHostRpc } = await seeded(10);
    expect(await harness.behavior.callRpc("insights_regenerate", null)).toMatchObject({ ok: true });
    expect(callHostRpc.mock.calls.filter(([call]) => call.method === "profile")).toHaveLength(1);
  });
});

describe("leaderboard public routes", () => {
  async function up() {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.setSettings({ leaderboardHost: true });
    const { code: invite } = (await harness.behavior.callRpc("leaderboard_admin_invite_create", { label: "test", maxUses: 20 })) as { code: string };
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      harness.behavior.fetchHttp("POST", path, { body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } });
    return { harness, post, invite };
  }

  it("join → report → board → leave", async () => {
    const { harness, post, invite } = await up();
    const joined = (await (await post("/leaderboard/join", { displayName: "  Ann  ", invite })).json()) as { memberId: string; token: string };
    expect(joined.memberId).toMatch(/^[a-z0-9]{12}$/u);
    const bob = (await (await post("/leaderboard/join", { displayName: "Bob", invite })).json()) as { memberId: string; token: string };

    const today = new Date().toISOString().slice(0, 10);
    expect((await post("/leaderboard/report", { ...joined, days: [{ day: today, words: 400, clips: 4 }] })).status).toBe(200);
    expect((await post("/leaderboard/report", { ...bob, days: [{ day: today, words: 900, clips: 9 }] })).status).toBe(200);

    const board = (await (await harness.behavior.fetchHttp("GET", `/leaderboard/board?period=week&me=${joined.memberId}`)).json()) as { total: number; members: { displayName: string; rank: number; words: number }[]; me: { rank: number } };
    expect(board.total).toBe(2);
    expect(board.members.map((m) => [m.rank, m.displayName, m.words])).toEqual([[1, "Bob", 900], [2, "Ann", 400]]);
    expect(board.me).toMatchObject({ rank: 2 });

    const health = (await (await harness.behavior.fetchHttp("GET", "/leaderboard/health")).json()) as { ok: boolean; members: number; inviteOnly: boolean };
    expect(health).toEqual({ ok: true, members: 2, inviteOnly: true });

    expect((await post("/leaderboard/leave", { memberId: joined.memberId, token: joined.token })).status).toBe(200);
    const after = (await (await harness.behavior.fetchHttp("GET", "/leaderboard/board?period=all")).json()) as { total: number };
    expect(after.total).toBe(1);
  });

  it("rejects bad names, bad tokens, bad days", async () => {
    const { post, invite } = await up();
    expect((await post("/leaderboard/join", { displayName: "x", invite })).status).toBe(400);
    const joined = (await (await post("/leaderboard/join", { displayName: "Ann", invite })).json()) as { memberId: string; token: string };
    expect((await post("/leaderboard/report", { memberId: joined.memberId, token: "wrong", days: [{ day: "2026-09-15", words: 1, clips: 1 }] })).status).toBe(401);
    expect((await post("/leaderboard/report", { ...joined, days: [{ day: "2026-09-15", words: 999_999, clips: 1 }] })).status).toBe(400);
    expect((await post("/leaderboard/report", { ...joined, days: "nope" })).status).toBe(400);
  });

  it("requires a valid, unrevoked, unexhausted invite and honours the member cap", async () => {
    const { harness, post, invite } = await up();
    expect((await post("/leaderboard/join", { displayName: "NoInvite" })).status).toBe(403);
    expect((await post("/leaderboard/join", { displayName: "Wrong", invite: "nope1234" })).status).toBe(403);
    const { code: single } = (await harness.behavior.callRpc("leaderboard_admin_invite_create", { label: "one", maxUses: 1 })) as { code: string };
    expect((await post("/leaderboard/join", { displayName: "First", invite: single })).status).toBe(200);
    expect((await post("/leaderboard/join", { displayName: "Second", invite: single })).status).toBe(403);
    await harness.behavior.callRpc("leaderboard_admin_invite_revoke", { code: invite });
    expect((await post("/leaderboard/join", { displayName: "Late", invite })).status).toBe(403);
    await harness.behavior.setSettings({ leaderboardMaxMembers: "1" });
    const { code: fresh } = (await harness.behavior.callRpc("leaderboard_admin_invite_create", { label: "fresh", maxUses: 5 })) as { code: string };
    expect((await post("/leaderboard/join", { displayName: "Overflow", invite: fresh })).status).toBe(403);
    const overview = (await harness.behavior.callRpc("leaderboard_admin_overview", null)) as { hosting: boolean; members: { displayName: string }[]; invites: unknown[]; events: { kind: string }[]; counts: { rejected: number } };
    expect(overview.hosting).toBe(true);
    expect(overview.members.map((m) => m.displayName)).toEqual(["First"]);
    expect(overview.invites).toHaveLength(3);
    expect(overview.counts.rejected).toBeGreaterThanOrEqual(4);
  });

  it("admin can remove a member; CLI mirrors the admin surface", async () => {
    const { harness, post, invite } = await up();
    const joined = (await (await post("/leaderboard/join", { displayName: "Ann", invite })).json()) as { memberId: string };
    expect(await harness.behavior.callRpc("leaderboard_admin_member_remove", { memberId: joined.memberId })).toEqual({ ok: true });
    expect(((await harness.behavior.callRpc("leaderboard_admin_overview", null)) as { members: unknown[] }).members).toHaveLength(0);
    const list = await harness.behavior.runCli(["invites"]);
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain(invite);
    const created = await harness.behavior.runCli(["invite", "Beta testers", "--uses", "3"]);
    expect(created.exitCode).toBe(0);
    expect(created.stdout).toMatch(/[a-z0-9]{8}/u);
    const members = await harness.behavior.runCli(["members", "--json"]);
    expect(JSON.parse(members.stdout)).toEqual([]);
  });

  it("rate limits joins per ip", async () => {
    const { post, invite } = await up();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i += 1) statuses.push((await post("/leaderboard/join", { displayName: `User ${i}`, invite }, { "x-forwarded-for": "203.0.113.9" })).status);
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  });
});

describe("leaderboard client", () => {
  const today = new Date().toISOString().slice(0, 10);
  function fakeRemote() {
    const calls: { url: string; body: unknown }[] = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      calls.push({ url: u, body: init?.body === undefined ? null : JSON.parse(String(init.body)) });
      if (u.endsWith("/join")) return new Response(JSON.stringify({ memberId: "abcdefghijkl", token: "t0k" }));
      if (u.endsWith("/report")) return new Response(JSON.stringify({ ok: true }));
      if (u.endsWith("/leave")) return new Response(JSON.stringify({ ok: true }));
      if (u.includes("/board")) return new Response(JSON.stringify({ period: "week", total: 1, offset: 0, members: [{ rank: 1, memberId: "abcdefghijkl", displayName: "Pritam", words: 4, delta: null }], me: null }));
      return new Response("nope", { status: 404 });
    });
    lbFetchMock.mockImplementation(fetchImpl as unknown as typeof fetch);
    return calls;
  }

  it("joins with the display name, reports daily totals on the schedule, reads the board", async () => {
    const calls = fakeRemote();
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.setSettings({ leaderboard: true, displayName: "Pritam", leaderboardInvite: "inv1te00", leaderboardUrl: "https://voice.example.test/api/v1/plugins/local-voice/http/leaderboard" });
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", clipPayload);

    expect(await harness.behavior.callRpc("leaderboard_join", null)).toMatchObject({ ok: true, memberId: "abcdefghijkl" });
    expect(calls[0]).toMatchObject({ url: "https://voice.example.test/api/v1/plugins/local-voice/http/leaderboard/join", body: { displayName: "Pritam", invite: "inv1te00" } });

    await harness.behavior.runSchedule("leaderboard-report");
    const report = calls.find((c) => c.url.endsWith("/report"));
    expect(report?.body).toMatchObject({ memberId: "abcdefghijkl", token: "t0k", days: [{ day: today, words: 4, clips: 1 }] });

    const status = await harness.behavior.callRpc("leaderboard_status", null);
    expect(status).toMatchObject({ enabled: true, joined: true, memberId: "abcdefghijkl", displayName: "Pritam" });

    const board = await harness.behavior.callRpc("leaderboard_board", { period: "week", offset: 0 });
    expect(board).toMatchObject({ total: 1, members: [{ rank: 1, displayName: "Pritam" }] });

    expect(await harness.behavior.callRpc("leaderboard_leave", null)).toEqual({ ok: true });
    expect(await harness.behavior.callRpc("leaderboard_status", null)).toMatchObject({ joined: false });
  });

  it("does nothing on the schedule when opted out", async () => {
    const calls = fakeRemote();
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.runSchedule("leaderboard-report");
    expect(calls).toHaveLength(0);
  });
});

describe("Claude", () => {
  const claude = { baseUrl: "http://pool", token: "very-secret" };
  const problem = { message: "Claude's usage limit is reached.", cause: "Claude: rate_limit" };
  const status = (harness: ReturnType<typeof makeHost>["harness"]) => harness.behavior.callRpc("voice_status", null);

  it("is reached through bb's Account Pooler: the way goes along with every call that needs it, and nowhere else", async () => {
    const { bb, harness, callHostRpc } = makeHost({ claude });
    const replies: Record<string, unknown> = { classify: { labels: ["code"] }, profile: { ok: false }, "ai.voice.transcribe": { ok: true, model: "scribe_v2", text: "Hi." } };
    callHostRpc.mockImplementation(async ({ method }) => replies[method] ?? { ok: true });
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.setSettings({ threads: "3" });
    await harness.behavior.callRpc("rec_open", { uid: "clip-abcdefgh", surface: "field", mime: "audio/webm", startedAt: 1, live: true });
    await harness.behavior.callRpc("rec_put", { uid: "clip-abcdefgh", seq: 0, data: ["AAAA"] });
    await harness.inspection.registrations.aiServiceRegistrations[0]!.transcribe!(new File(["audio"], "clip.webm"), { signal: new AbortController().signal, hint: null });
    await harness.behavior.experimental_emitHostSignal("host-1", "clip", clipPayload);
    await harness.behavior.runSchedule("classify");
    await harness.behavior.callRpc("insights_regenerate", null);
    const calls = () => harness.inspection.experimental_hostRpcCalls;
    await vi.waitFor(() => expect(calls().map((c) => c.method).sort()).toEqual(["ai.voice.transcribe", "classify", "configure", "profile", "recAppend", "recStart"]));
    for (const call of calls()) expect((call.input as { claude?: unknown }).claude).toEqual(["configure", "recAppend"].includes(call.method) ? undefined : claude);
    expect(JSON.stringify([harness.inspection.logEntries, await status(harness)])).not.toContain("very-secret");
  });

  it("without the pooler, is left to the host's own login", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.callRpc("rec_open", { uid: "clip-abcdefgh", surface: "field", mime: "audio/webm", startedAt: 1, live: true });
    await vi.waitFor(() => expect(harness.inspection.experimental_hostRpcCalls.find((c) => c.method === "recStart")!.input).toMatchObject({ claude: null }));
  });

  it("the page hears why the last text was not cleaned up, until one is or the clean-up is off", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    const told = () => harness.inspection.realtimeSignals.filter((s) => s.channel === "voice-status").length;
    expect(await status(harness)).toMatchObject({ cleanUpProblem: null });
    await harness.behavior.experimental_emitHostSignal("host-1", "cleanUp", { problem });
    await harness.behavior.experimental_emitHostSignal("host-1", "cleanUp", { problem });
    expect(await status(harness)).toMatchObject({ cleanUpProblem: "Claude's usage limit is reached." });
    expect(told()).toBe(1);
    expect(harness.inspection.logEntries.filter((e) => e.message.includes("Claude: rate_limit"))).toHaveLength(1);
    await harness.behavior.setSettings({ polish: false });
    expect(await status(harness)).toMatchObject({ cleanUpProblem: null });
    await harness.behavior.setSettings({ polish: true });
    await harness.behavior.experimental_emitHostSignal("host-1", "cleanUp", { problem: null });
    expect(await status(harness)).toMatchObject({ cleanUpProblem: null });
    expect(told()).toBe(2);
  });

  it("is left alone for half an hour when it labels nothing, or until it cleans up a text again", async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });
    try {
      const { bb, harness, callHostRpc } = makeHost();
      callHostRpc.mockImplementation(async ({ method }) => (method === "classify" ? { labels: [null] } : { ok: true }));
      await plugin(bb);
      cleanup = () => harness.lifecycle.dispose();
      await harness.behavior.experimental_emitHostSignal("host-1", "clip", clipPayload);
      const asked = async () => {
        await harness.behavior.runSchedule("classify");
        return harness.inspection.experimental_hostRpcCalls.filter((c) => c.method === "classify").length;
      };
      expect(await asked()).toBe(1);
      expect(await asked()).toBe(1);
      vi.setSystemTime(Date.now() + 30 * 60_000);
      expect(await asked()).toBe(2);
      expect(await asked()).toBe(2);
      await harness.behavior.experimental_emitHostSignal("host-1", "cleanUp", { problem: null });
      expect(await asked()).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("bb's own voice path", () => {
  it("saves the composer's file before transcribing it, answers with the text, and knows the same file again", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    const service = harness.inspection.registrations.aiServiceRegistrations[0]!;
    const file = () => new File(["composer audio"], "recording.webm", { type: "audio/webm" });
    const answer = service.transcribe!(file(), { signal: new AbortController().signal, hint: null });
    await vi.waitFor(() => expect(harness.inspection.experimental_hostRpcCalls.map((c) => c.method)).toContain("recFinish"));
    const job = (harness.inspection.experimental_hostRpcCalls.find((c) => c.method === "recStart")!.input as { id: string }).id;
    expect(await harness.behavior.callRpc("history_list", { before: null, limit: 5, query: null })).toMatchObject({ clips: [{ status: "transcribing", saved: true, audioBytes: 14 }] });
    await harness.behavior.experimental_emitHostSignal("host-1", "rec", { ok: true, id: job, at: 1, engine: "scribe", model: "scribe_v2", language: "English", durationMs: 1000, rawText: "hi", text: "Hi.", polished: true, translated: false, asrMs: 1, polishMs: 1, chunks: 1, note: null });
    await expect(answer).resolves.toBe("Hi.");
    await expect(service.transcribe!(file(), { signal: new AbortController().signal, hint: null })).resolves.toBe("Hi.");
    expect(harness.inspection.experimental_hostRpcCalls.filter((c) => c.method === "recStart")).toHaveLength(1);
  });

  it("keeps the recording when bb stops waiting", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    const controller = new AbortController();
    const answer = harness.inspection.registrations.aiServiceRegistrations[0]!.transcribe!(new File(["audio"], "recording.webm"), { signal: controller.signal, hint: null });
    await vi.waitFor(() => expect(harness.inspection.experimental_hostRpcCalls.map((c) => c.method)).toContain("recFinish"));
    controller.abort();
    await expect(answer).rejects.toThrow("Recording saved");
    expect(await harness.behavior.callRpc("history_list", { before: null, limit: 5, query: null })).toMatchObject({ clips: [{ audioBytes: 5 }] });
  });
});

describe("recordings from the terminal", () => {
  it("lists them and transcribes one again with the engine asked for", async () => {
    const { bb, harness } = makeHost();
    await plugin(bb);
    cleanup = () => harness.lifecycle.dispose();
    await harness.behavior.callRpc("rec_transcribe", { uid: "clip-abcdefgh", surface: "field", mime: "audio/ogg", data: Buffer.from("whole").toString("base64") });
    const run = (argv: string[]) => harness.behavior.runCli(argv);
    expect((await run(["recordings"])).stdout).toMatch(/^1 .*transcribing/u);
    expect(await run(["transcribe", "1", "--engine", "whisper"])).toMatchObject({ exitCode: 0 });
    await vi.waitFor(() => expect(harness.inspection.experimental_hostRpcCalls.filter((c) => c.method === "recStart").at(-1)!.input).toMatchObject({ engines: ["whisper"], live: false }));
    expect(await run(["transcribe", "99"])).toMatchObject({ exitCode: 1, stderr: "That recording is gone." });
    expect(await run(["transcribe", "1", "--engine", "siri"])).toMatchObject({ exitCode: 1 });
  });
});
