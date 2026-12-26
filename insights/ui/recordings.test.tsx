// @vitest-environment jsdom
// The recordings page and the row above the composer, over a pretend omni.
import { loadPluginApp, renderSlot, type CapturedPluginApp, type RenderedSlot } from "@get-bb/plugin-sdk/testing/app";
import { fireEvent, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceClient } from "../../client";
import type { ClipRowDto, MakingDto, OfferDto, TranscriptionMode } from "../rpc";
import { fmtBytes, fmtClock, fmtDay, recordingName } from "./fmt";
import { statusOf } from "./RecordingRow";

const NOW = new Date(2026, 11, 26, 14, 41).getTime();
const DAY = 86_400_000;

const clip = (id: number, o: Partial<ClipRowDto> = {}): ClipRowDto => ({
  id, uid: `clip-server-${id}`, at: NOW - (1000 - id) * 60_000, day: "2026-12-26", surface: "composer", language: "English", durationMs: 72_000, text: `Text ${id}.`, words: 2, translated: false,
  engine: "scribe", engines: ["scribe"], status: "done", error: null, note: null, stage: null, endReason: "stopped", saved: true, nextTryAt: null, audioBytes: 1000, ...o,
});

/** omni, as far as the page can tell. */
function pretendOmni(clips: ClipRowDto[] = [], offers: OfferDto[] = []) {
  const omni = {
    clips,
    offers,
    making: [] as MakingDto[],
    mode: "auto" as TranscriptionMode,
    cleanUpProblem: null as string | null,
    reachable: true,
    transcribe: vi.fn((_: { id: number; engine: string; fresh: boolean }) => ({ ok: true })),
    lists: vi.fn(),
    rpc: {} as Record<string, (input: any) => unknown>,
  };
  omni.rpc = {
    history_list: ({ before, limit, query }) => {
      omni.lists({ before, limit, query });
      if (!omni.reachable) throw new Error("fetch failed");
      const rows = omni.clips.filter((c) => (before === null || c.at < before) && (query === null || c.text.includes(query))).sort((a, b) => b.at - a.at);
      return { clips: rows.slice(0, limit), hasMore: rows.length > limit };
    },
    voice_status: () => ({ server: "omni", mode: omni.mode, cleanUpProblem: omni.cleanUpProblem }),
    voice_mode: ({ mode }) => ({ mode: (omni.mode = mode) }),
    clip_transcribe: omni.transcribe as never,
    clip_delete: ({ id }) => {
      omni.clips = omni.clips.filter((c) => c.id !== id);
      return { ok: true };
    },
    insights_clear: () => {
      omni.clips = [];
      return { ok: true };
    },
    rec_offers: () => ({ offers: omni.offers, making: omni.making }),
  };
  return omni;
}

let app: CapturedPluginApp;
let slot: RenderedSlot | null = null;
let saved: ReturnType<typeof vi.fn>;
/** What the page's own calls (outside `useRpc`) got through. */
let wire: { method: string; input: any }[];
let online: boolean;
/** omni takes a whole recording in one call. */
let takes: boolean;

class FakeAudio extends EventTarget {
  static made: FakeAudio[] = [];
  src = "";
  preload = "";
  paused = true;
  ended = false;
  currentTime = 0;
  duration = Number.NaN;
  constructor() {
    super();
    FakeAudio.made.push(this);
  }
  async play() {
    this.paused = false;
    this.duration = 72;
    this.dispatchEvent(new Event("play"));
  }
  pause() {
    this.paused = true;
    this.dispatchEvent(new Event("pause"));
  }
}

beforeEach(async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  FakeAudio.made = [];
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  wire = [];
  online = true;
  takes = false;
  window.fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (!online) throw new TypeError("Failed to fetch");
    const method = String(url).split("/rpc/")[1]!;
    const input = JSON.parse(init.body as string);
    wire.push({ method, input });
    return new Response(JSON.stringify({ ok: true, result: { ok: true, id: 1, through: 0, saved: takes && method === "rec_close", result: null } }));
  }) as never;
  app = await loadPluginApp(() => import("../../app"));
  saved = vi.fn(async () => "started");
  (globalThis as any).__bbPluginRuntime.pluginSdkApp.experimental_saveFile = saved;
});
afterEach(() => {
  slot?.lifecycle.unmount();
  slot = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const openPage = (omni: ReturnType<typeof pretendOmni>) => (slot = renderSlot(app.navPanels[0]!, { subPath: "" } as never, { rpc: omni.rpc as never }));
const openBanner = (omni: ReturnType<typeof pretendOmni>, text = "") =>
  (slot = renderSlot(app.composerCustomizations[0]!.banners![0]!, {}, { rpc: omni.rpc as never, composer: { text, scope: { kind: "thread", threadId: "thr_1" } as never } }));
const row = (id: number) => within(document.querySelector<HTMLElement>(`[data-clip-id="${id}"]`)!);
const openMenu = (trigger: HTMLElement) => fireEvent.keyDown(trigger, { key: "Enter" });

describe("labels", () => {
  it("speak the user's own time", () => {
    expect([fmtClock(72_000), fmtClock(3_723_000), fmtClock(400)]).toEqual(["1:12", "1:02:03", "0:00"]);
    expect([fmtBytes(200), fmtBytes(340_400), fmtBytes(2_140_000)]).toEqual(["1 KB", "340 KB", "2.1 MB"]);
    expect([NOW, NOW - DAY, NOW - 4 * DAY, NOW - 400 * DAY].map((at) => fmtDay(at, NOW))).toEqual(["Today", "Yesterday", "Tuesday, December 22", "Friday, November 21, 2025"]);
    expect(recordingName(NOW)).toBe("voice-2026-12-26-1441");
  });

  it("say where a recording stands", () => {
    const line = (o: Partial<ClipRowDto>) => {
      const status = statusOf(clip(1, o), "omni");
      return status === null ? null : [status.text, status.detail].filter(Boolean).join(" ");
    };
    expect(line({})).toBeNull();
    expect(line({ status: "transcribing", stage: { engine: "scribe", why: null } })).toBe("Transcribing with ElevenLabs…");
    expect(line({ status: "transcribing", stage: { engine: "whisper", why: "ElevenLabs did not answer." } })).toBe("ElevenLabs did not answer. Trying Whisper on omni…");
    expect(line({ status: "failed", text: "", engines: [], error: "ElevenLabs is down.", nextTryAt: NOW + 5 * 60_000 })).toBe("No text yet. ElevenLabs is down. Next try at 2:46 pm.");
    expect(line({ status: "kept", at: NOW, text: "", engines: [], endReason: "cancelled" })).toBe("Discarded. Kept until Jan 2.");
    expect(line({ error: "Whisper is missing." })).toBe("The last try failed. Whisper is missing.");
    expect(line({ saved: false })).toMatch(/^Only part of it is here/u);
    expect(line({ text: "" })).toBe("No speech in this one.");
  });
});

describe("the list", () => {
  it("shows days, texts and what went wrong, with every action in sight", async () => {
    const page = openPage(
      pretendOmni([
        clip(999, { status: "transcribing", text: "", engines: [] }),
        clip(998, { status: "failed", text: "", engines: [], error: "Both engines failed." }),
        clip(3, { at: NOW - DAY, text: "The deploy failed yesterday." }),
      ]),
    );
    await page.findByText("Today");
    expect(page.getByText("Yesterday")).toBeTruthy();
    expect(row(999).getByText("Transcribing…")).toBeTruthy();
    expect(row(999).queryByRole("button", { name: "Delete" })).toBeNull();
    expect(row(998).getByText("No text yet.").parentElement!.textContent).toBe("No text yet. Both engines failed.");
    expect(row(998).getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(row(3).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual([
      "Play", "Download the audio", "Copy the text", "Transcribe again", "Delete", "Transcribe with another engine",
    ]);
    expect(document.querySelector('[data-clip-id="3"] p')!.textContent).toBe("2:41 pm · 1:12");
  });

  it("plays one recording at a time, and pauses it", async () => {
    const page = openPage(pretendOmni([clip(2), clip(1)]));
    await page.findByText("Text 1.");
    fireEvent.click(row(2).getByRole("button", { name: "Play" }));
    const [first] = FakeAudio.made;
    expect(first!.src).toBe("/api/v1/plugins/local-voice/http/clip-audio?id=2");
    fireEvent.click(await row(2).findByRole("button", { name: "Pause" }));
    expect(first!.paused).toBe(true);
    fireEvent.click(await row(2).findByRole("button", { name: "Play" }));
    fireEvent.click(row(1).getByRole("button", { name: "Play" }));
    expect(FakeAudio.made).toHaveLength(2);
    expect(first!.paused).toBe(true);
    await row(1).findByRole("button", { name: "Pause" });
    expect(row(2).queryByRole("button", { name: "Pause" })).toBeNull();
    expect(row(1).getByRole("slider")).toBeTruthy();
  });

  it("downloads under the time it was recorded, and copies the text", async () => {
    const page = openPage(pretendOmni([clip(1, { at: NOW })]));
    await page.findByText("Text 1.");
    fireEvent.click(row(1).getByRole("button", { name: "Download the audio" }));
    expect(saved).toHaveBeenCalledWith({ fileName: "voice-2026-12-26-1441.m4a", url: "/api/v1/plugins/local-voice/http/clip-audio?id=1&download=voice-2026-12-26-1441" });
    fireEvent.click(row(1).getByRole("button", { name: "Copy the text" }));
    await vi.waitFor(() => expect(page.inspection.experimental_clipboardWrites).toEqual([{ text: "Text 1." }]));
  });

  it("retries a failed one and shows it as under way at once", async () => {
    const omni = pretendOmni([clip(1, { status: "failed", text: "", engines: [], error: "It broke." })]);
    let answer = (_: unknown) => {};
    omni.rpc.clip_transcribe = (input) => {
      omni.transcribe(input);
      return new Promise((resolve) => (answer = resolve));
    };
    const page = openPage(omni);
    fireEvent.click(await page.findByRole("button", { name: "Try again" }));
    await row(1).findByText("Transcribing…");
    expect(omni.transcribe).toHaveBeenCalledWith({ id: 1, engine: "auto", fresh: true });
    omni.clips = [clip(1, { text: "Now it works." })];
    answer({ ok: true });
    await page.findByText("Now it works.");
    expect(row(1).queryByText("Transcribing…")).toBeNull();
  });

  it("switches engines: a text that exists comes back as it is, a new one is made", async () => {
    const omni = pretendOmni([clip(2, { engines: ["scribe", "whisper"] }), clip(1)]);
    const page = openPage(omni);
    await page.findByText("Text 1.");
    for (const id of [2, 1]) {
      openMenu(row(id).getByRole("button", { name: "Transcribe with another engine" }));
      const options = await page.findAllByRole("menuitemradio");
      expect(options.map((o) => [o.textContent, o.getAttribute("aria-checked")])).toEqual([["ElevenLabs", "true"], ["Whisper on omni", "false"]]);
      fireEvent.click(options[1]!);
      await vi.waitFor(() => expect(page.queryByRole("menuitemradio")).toBeNull());
    }
    expect(omni.transcribe.mock.calls.map(([input]) => input)).toEqual([
      { id: 2, engine: "whisper", fresh: false },
      { id: 1, engine: "whisper", fresh: true },
    ]);
  });

  it("changes what transcribes new recordings", async () => {
    const omni = pretendOmni();
    const page = openPage(omni);
    const picker = await page.findByRole("button", { name: "Transcribe with ElevenLabs" });
    openMenu(picker);
    fireEvent.click(await page.findByText("Whisper on omni"));
    await vi.waitFor(() => expect(omni.mode).toBe("whisper"));
    expect(page.getByRole("button", { name: "Transcribe with Whisper on omni", hidden: true })).toBeTruthy();
  });

  it("asks before it deletes one, or all of them", async () => {
    const omni = pretendOmni([clip(2), clip(1)]);
    const page = openPage(omni);
    await page.findByText("Text 1.");
    fireEvent.click(row(1).getByRole("button", { name: "Delete" }));
    const dialog = within(await page.findByRole("dialog"));
    expect(omni.clips).toHaveLength(2);
    fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
    await vi.waitFor(() => expect(page.queryByText("Text 1.")).toBeNull());
    expect(omni.clips.map((c) => c.id)).toEqual([2]);
    page.lifecycle.unmount();

    const menu = (slot = renderSlot({ component: app.navPanels[0]!.headerContent! }, {} as never, { rpc: omni.rpc as never }));
    openMenu(menu.getByRole("button", { name: "More" }));
    fireEvent.click(await menu.findByText("Delete all recordings"));
    fireEvent.click(await menu.findByRole("button", { name: "Cancel" }));
    expect(omni.clips).toHaveLength(1);
    openMenu(menu.getByRole("button", { name: "More" }));
    fireEvent.click(await menu.findByText("Delete all recordings"));
    fireEvent.click(await menu.findByRole("button", { name: "Delete all" }));
    await vi.waitFor(() => expect(omni.clips).toEqual([]));
  });

  it("follows changes on omni without losing the older pages, and catches up after a lost connection", async () => {
    const omni = pretendOmni(Array.from({ length: 260 }, (_, i) => clip(i + 1)));
    const page = openPage(omni);
    await page.findByText("Text 260.");
    const shown = () => document.querySelectorAll("[data-clip-id]").length;
    expect(shown()).toBe(50);
    for (const count of [100, 150, 200, 250, 260]) {
      fireEvent.click(page.getByText("Show older"));
      await vi.waitFor(() => expect(shown()).toBe(count));
    }
    expect(page.queryByText("Show older")).toBeNull();
    omni.clips = [clip(261, { text: "Brand new." }), ...omni.clips.filter((c) => c.id !== 200)];
    await page.behavior.emitRealtime("voice-history", { id: 261, status: "done" });
    await page.findByText("Brand new.");
    expect(page.queryByText("Text 200.")).toBeNull();
    expect(page.getByText("Text 1.")).toBeTruthy();
    expect(shown()).toBe(260);
    expect(page.queryByText("Show older")).toBeNull();

    await page.behavior.setRealtimeConnectionState("reconnecting");
    omni.clips = [clip(262, { text: "Made meanwhile." }), ...omni.clips];
    await page.behavior.setRealtimeConnectionState("connected");
    await page.findByText("Made meanwhile.");
  });

  it("searches, says when nothing matches, and offers another try when omni is away", async () => {
    const omni = pretendOmni([clip(2, { text: "The deploy failed." }), clip(1)]);
    const page = openPage(omni);
    await page.findByText("Text 1.");
    fireEvent.change(page.getByRole("searchbox"), { target: { value: " deploy " } });
    await vi.waitFor(() => expect(page.queryByText("Text 1.")).toBeNull());
    expect(page.getByText("The deploy failed.")).toBeTruthy();
    fireEvent.change(page.getByRole("searchbox"), { target: { value: "zebra" } });
    await page.findByText("Nothing matches “zebra”.");
    omni.reachable = false;
    fireEvent.change(page.getByRole("searchbox"), { target: { value: "" } });
    await page.findByText("Could not reach omni.");
    omni.reachable = true;
    fireEvent.click(page.getByRole("button", { name: "Try again" }));
    await page.findByText("Text 1.");
    expect(page.queryByText("Could not reach omni.")).toBeNull();
  });

  it("says why the last text was not cleaned up, and stops when one is", async () => {
    const omni = pretendOmni([clip(1)]);
    omni.cleanUpProblem = "Claude's usage limit is reached.";
    const page = openPage(omni);
    expect((await page.findByRole("status")).textContent).toBe("Your last text was not cleaned up. Claude's usage limit is reached.");
    omni.cleanUpProblem = null;
    await page.behavior.emitRealtime("voice-status", {});
    await vi.waitFor(() => expect(page.queryByRole("status")).toBeNull());
  });

  it("starts with an empty list", async () => {
    await openPage(pretendOmni()).findByText(/^No recordings yet/u);
  });
});

/** A recording this browser could not send: stopped, and omni out of reach. */
async function strand(surface: "composer" | "field" = "field"): Promise<{ remoteUid: string; bytes: number }> {
  const { outbox } = voiceClient();
  online = false;
  const recording = outbox.record(surface, "audio/webm");
  recording.append(new Blob([new Uint8Array(2000)]));
  await recording.read;
  recording.close();
  await vi.waitFor(() => expect(outbox.items().find((i) => i.uid === recording.uid)).toMatchObject({ state: "waiting", attended: false }));
  return { remoteUid: recording.remoteUid, bytes: recording.size };
}
const onDevice = () => (window as any)[Symbol.for("bb-local-voice.recordings/1")] as Map<string, { drop: () => void; poke: (stuckMs: number) => void }>;
const clearDevice = () => {
  for (const recording of onDevice().values()) recording.drop();
  onDevice().clear();
};

describe("what is still on this device", () => {
  afterEach(clearDevice);

  it("is shown once, plays and downloads from here", async () => {
    const { remoteUid } = await strand();
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:here" }));
    const page = openPage(pretendOmni([clip(2, { uid: remoteUid, status: "recording", saved: false, text: "" }), clip(1)]));
    await page.findByText("Text 1.");
    const here = within(page.getByRole("region", { name: "Still in this browser" }));
    expect(here.getByText("Waiting for a connection. It uploads by itself.")).toBeTruthy();
    expect(here.queryByRole("progressbar")).toBeNull(); // nothing is on its way yet
    expect(document.querySelector('[data-clip-id="2"]')).toBeNull();
    fireEvent.click(here.getByRole("button", { name: "Download the audio" }));
    await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved.mock.calls[0]![0]).toMatchObject({ fileName: "voice-2026-12-26-1441.webm" });
    expect((saved.mock.calls[0]![0] as { blob: Blob }).blob.size).toBe(2000);
    fireEvent.click(here.getByRole("button", { name: "Play" }));
    await vi.waitFor(() => expect(FakeAudio.made[0]?.src).toBe("blob:here"));
  });
});

describe("above the composer", () => {
  afterEach(clearDevice);
  const offer = (id: number, text: string): OfferDto => ({ id, uid: `clip-offer-${id}`, at: NOW, durationMs: 9000, text });

  it("offers a text that never arrived, and puts it at the end of the draft", async () => {
    const omni = pretendOmni([], [offer(8, "Fix the login page."), offer(7, "An older one.")]);
    const banner = openBanner(omni, "Already typed");
    await banner.findByText("Recorded at 2:41 pm");
    expect(banner.getByText(/Fix the login page\./u)).toBeTruthy();
    expect(banner.getByRole("button", { name: "1 more recording" })).toBeTruthy();
    fireEvent.click(banner.getByRole("button", { name: "Insert" }));
    expect(banner.inspection.composer.text).toMatch(/^Already typed\s+Fix the login page\.$/u);
    await vi.waitFor(() => expect(wire).toContainEqual({ method: "rec_seen", input: { id: 8 } }));
    // The next one; dismissing it is enough to be rid of it, even while omni still lists it.
    expect(await banner.findByText(/An older one\./u)).toBeTruthy();
    fireEvent.click(banner.getByRole("button", { name: "Dismiss" }));
    await vi.waitFor(() => expect(wire).toContainEqual({ method: "rec_seen", input: { id: 7 } }));
    await banner.behavior.emitRealtime("voice-history", { id: 7, status: "seen" });
    await vi.waitFor(() => expect(banner.queryByRole("group")).toBeNull());
    expect(banner.inspection.composer.text).not.toMatch(/older/u);
  });

  it("shows an offer as soon as omni has the text", async () => {
    const omni = pretendOmni();
    const asked = vi.fn(() => ({ offers: omni.offers, making: omni.making }));
    omni.rpc.rec_offers = asked;
    const banner = openBanner(omni);
    await vi.waitFor(() => expect(asked).toHaveBeenCalled());
    expect(banner.queryByRole("group")).toBeNull();
    omni.offers.push(offer(9, "Left by a tab that was closed."));
    await banner.behavior.emitRealtime("voice-history", { id: 9, status: "done" });
    expect(await banner.findByText(/Left by a tab that was closed\./u)).toBeTruthy();
  });

  it("goes from the upload to the text without going blank in between", async () => {
    const { remoteUid } = await strand();
    const omni = pretendOmni();
    const banner = openBanner(omni);
    await banner.findByText(/Uploads when the connection is back\./u);
    let blank = 0;
    const watch = new MutationObserver(() => (blank += banner.queryByRole("group", { name: "Recorded at 2:41 pm" }) === null ? 1 : 0));
    watch.observe(document.body, { childList: true, subtree: true, characterData: true });
    // The network is back; what became of the recording is known a while after omni has it.
    let tell = () => {};
    const told = new Promise<void>((resolve) => (tell = resolve));
    omni.rpc.rec_offers = async () => (await told, { offers: omni.offers, making: omni.making });
    omni.making.push({ id: 9, uid: remoteUid, at: NOW, nextTryAt: null });
    [online, takes] = [true, true];
    for (const recording of onDevice().values()) recording.poke(0);
    await banner.findByText(/Transcribing…/u);
    expect(voiceClient().outbox.items()).toEqual([]);
    tell();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(banner.getByText(/Transcribing…/u)).toBeTruthy();
    omni.making = [];
    omni.offers.push({ id: 9, uid: remoteUid, at: NOW, durationMs: 9000, text: "Fix the login page." });
    await banner.behavior.emitRealtime("voice-history", { id: 9, status: "done" });
    expect(await banner.findByText(/Fix the login page\./u)).toBeTruthy();
    watch.disconnect();
    expect(blank).toBe(0);
  });

  it("says when the text is tried for again, and can be closed until it is there", async () => {
    const omni = pretendOmni();
    omni.making.push({ id: 9, uid: "clip-offer-9", at: NOW, nextTryAt: NOW + 5 * 60_000 });
    const banner = openBanner(omni);
    await banner.findByText(/No text yet\. Next try at 2:46 pm\./u);
    fireEvent.click(banner.getByRole("button", { name: "Dismiss" }));
    expect(banner.queryByRole("group")).toBeNull();
    omni.making = [];
    omni.offers.push(offer(9, "Fix the login page."));
    await banner.behavior.emitRealtime("voice-history", { id: 9, status: "done" });
    expect(await banner.findByText(/Fix the login page\./u)).toBeTruthy();
    expect(wire).not.toContainEqual({ method: "rec_seen", input: { id: 9 } });
  });

  it("is not in the way of a recording that is still being made here", async () => {
    const recording = voiceClient().outbox.record("field", "audio/webm");
    recording.append(new Blob([new Uint8Array(2000)]));
    await recording.read;
    const omni = pretendOmni([], [{ ...offer(9, "Its first part."), uid: recording.remoteUid }]);
    const banner = openBanner(omni);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(banner.queryByRole("group")).toBeNull();
  });

  it("leaves out what bb's own composer shows with its Retry button", async () => {
    voiceClient().outbox.bbHas("clip-offer-8");
    const banner = openBanner(pretendOmni([], [offer(8, "Fix the login page.")]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(banner.queryByRole("group")).toBeNull();
  });

  it("says that a recording waits here, and opens the list", async () => {
    await strand();
    const banner = openBanner(pretendOmni());
    await banner.findByText(/Safe in this browser\. Uploads when the connection is back\./u);
    fireEvent.click(banner.getByRole("button", { name: "Recordings" }));
    expect(banner.inspection.navigateCalls).toMatchObject([{ path: "voice" }]);
  });
});
