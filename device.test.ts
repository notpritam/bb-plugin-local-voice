// What a crash, a closed tab or a reload may cost: nothing. The browser's storage is
// real here (fake-indexeddb keeps it between page loads), and so is omni's database.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { advance, createOmni, noise, settle, sha, type Omni, type Tab } from "./device.testkit";
import { createIdbStore } from "./device-store";
import { takeLeftovers } from "./leftovers";
import type { Recording } from "./outbox";

let omni: Omni;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: new Date("2026-12-26T06:00:00Z") });
  omni = await createOmni();
});
afterEach(async () => {
  await omni.close();
  vi.useRealTimers();
});

async function talk(recording: Recording, ms: number, seed = 1): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for (let at = 0; at < ms; at += 250) {
    const slice = noise(2000, seed * 100_000 + at);
    parts.push(slice);
    recording.append(new Blob([slice]));
    await advance(250);
  }
  return new Uint8Array(Buffer.concat(parts));
}
const record = (tab: Tab) => tab.outbox.record("composer", "audio/webm;codecs=opus");

describe("the tab is killed", () => {
  it("while recording: the next page finishes the recording and offers its text", async () => {
    const tab = omni.openTab();
    const audio = await talk(record(tab), 5000);
    tab.kill();
    omni.openTab();
    await advance(1000);
    const [clip] = await omni.clips();
    expect(clip).toMatchObject({ status: "done", saved: true, endReason: "interrupted", text: `${audio.length} bytes` });
    expect(sha(omni.stored(clip!.id))).toBe(sha(audio));
    expect(await createIdbStore(omni.idb).list()).toEqual([]);
    await advance(10_000);
    expect(await omni.offers()).toMatchObject([{ id: clip!.id, text: `${audio.length} bytes` }]);
  });

  it("while recording without a network: what was only on the device goes up when it is opened again", async () => {
    const tab = omni.openTab();
    const recording = record(tab);
    const first = await talk(recording, 3000, 1);
    tab.offline();
    const second = await talk(recording, 120_000, 2);
    tab.kill();
    // Still no network the next time.
    const next = omni.openTab();
    await advance(5000);
    expect(next.outbox.items()).toMatchObject([{ bytes: first.length + second.length, state: "waiting" }]);
    next.online();
    await advance(3000);
    const clips = await omni.clips();
    expect(clips).toMatchObject([{ status: "done", saved: true }]);
    expect(sha(omni.stored(clips[0]!.id))).toBe(sha(Buffer.concat([first, second])));
  });

  it("right after Stop, before anything was confirmed", async () => {
    const tab = omni.openTab();
    const recording = record(tab);
    const audio = await talk(recording, 3000);
    omni.line.dead = true;
    recording.stop();
    void recording.finish().catch(() => undefined);
    await advance(500);
    tab.kill();
    omni.line.dead = false;
    omni.openTab();
    await advance(1000);
    const [clip] = await omni.clips();
    expect(clip).toMatchObject({ status: "done", saved: true, endReason: "stopped" });
    expect(sha(omni.stored(clip!.id))).toBe(sha(audio));
  });

  it("nobody comes back: after three minutes omni transcribes what it has", async () => {
    const tab = omni.openTab();
    const audio = await talk(record(tab), 5000);
    tab.kill();
    await advance(4 * 60_000, 1000);
    const service = omni.harness.behavior.runService("recordings");
    await settle();
    service.controller.abort();
    await advance(1000);
    expect(await omni.clips()).toMatchObject([{ status: "done", endReason: "interrupted", text: `${audio.length} bytes` }]);
  });

  it("after the last slice was on omni but not on the device yet: omni's longer copy counts", async () => {
    const tab = omni.openTab();
    const recording = record(tab);
    await talk(recording, 2000);
    tab.kill();
    const store = createIdbStore(omni.idb);
    const [left] = await store.list();
    // The device lost its last two slices.
    const kept = (await store.slices(left!.uid)).slice(0, 6);
    await store.remove(left!.uid);
    await store.save({ ...left!, slices: 6 }, kept.map((data, seq) => ({ seq, data })));
    omni.openTab();
    await advance(1000);
    expect(await omni.clips()).toMatchObject([{ saved: true, audioBytes: 16_000, text: "16000 bytes" }]);
  });
});

describe("two tabs", () => {
  it("one does not take over what the other is recording, and picks it up once that one is gone", async () => {
    const a = omni.openTab();
    const recording = record(a);
    const first = await talk(recording, 2000, 1);
    const b = omni.openTab();
    await advance(61_000, 1000); // b looks around every minute
    expect(await omni.clips()).toMatchObject([{ status: "recording" }]);
    const second = await talk(recording, 2000, 2);
    a.kill();
    await advance(61_000, 1000);
    const clips = await omni.clips();
    expect(clips).toHaveLength(1);
    expect(clips[0]).toMatchObject({ status: "done", saved: true });
    expect(sha(omni.stored(clips[0]!.id))).toBe(sha(Buffer.concat([first, second])));
    expect(b.outbox.items()).toEqual([]);
  });
});

describe("a rough day", () => {
  // Thirty recordings; the line drops, dies, loses replies, and the tab is killed at random moments.
  for (const seed of [1, 2, 3]) {
    it(`loses nothing (${seed})`, async () => {
      let x = seed * 7919;
      const chance = (p: number) => ((x = (x * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) < p;
      const made = new Map<string, string>();
      let tab = omni.openTab();
      let kills = 0;
      for (let n = 0; n < 30; n += 1) {
        const recording = record(tab);
        const parts: Uint8Array[] = [];
        let killed = false;
        for (let i = 0; i < 5; i += 1) {
          if (chance(0.25)) tab.offline();
          else if (chance(0.15)) omni.line.dead = true;
          else if (chance(0.6)) tab.online();
          if (chance(0.3)) omni.line.loseReplies = 1;
          parts.push(await talk(recording, 500, n * 10 + i + 1));
          if (chance(0.08)) {
            killed = true;
            break;
          }
        }
        await settle();
        if (!killed) {
          recording.stop();
          void recording.finish().catch(() => undefined);
          await advance(chance(0.5) ? 300 : 3000);
          killed = chance(0.3);
        }
        made.set(sha(Buffer.concat(parts)), recording.uid);
        if (killed) {
          tab.kill();
          kills += 1;
          tab = omni.openTab();
          if (!omni.line.up) (tab.win.navigator as { onLine: boolean }).onLine = false;
        }
      }
      omni.line.loseReplies = 0;
      tab.online();
      await advance(90_000, 500);
      const clips = await omni.clips();
      const stored = clips.map((clip) => sha(omni.stored(clip.id)));
      expect(new Set(stored)).toEqual(new Set(made.keys()));
      expect(clips).toHaveLength(30); // each of them once
      expect(clips.every((clip) => clip.saved && clip.status === "done")).toBe(true);
      expect(await createIdbStore(omni.idb).list()).toEqual([]);
      expect(kills).toBeGreaterThan(3);
    }, 60_000);
  }
});

describe("what bb kept on the device", () => {
  /** bb's own store, as bb makes it. */
  async function bbStore(rows: { id: string; audio: Uint8Array<ArrayBuffer>; createdAt: number }[]): Promise<void> {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const request = omni.idb.open("bb-voice-recordings");
      request.onupgradeneeded = () => request.result.createObjectStore("recordings");
      request.onsuccess = () => resolve(request.result);
    });
    const tx = db.transaction("recordings", "readwrite");
    for (const row of rows) {
      tx.objectStore("recordings").put({ id: row.id, key: "thread/1", audio: row.audio.buffer, mimeType: "audio/mp4", fileName: "recording.m4a", promptContext: null, delivery: "insert", createdAt: row.createdAt }, ["thread/1", row.id]);
    }
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  }
  const sweep = (tab: Tab) => takeLeftovers({ factory: omni.idb, outbox: tab.outbox, store: tab.store });

  it("goes to omni once, except what omni has already and what bb is still working on", async () => {
    const tab = omni.openTab();
    const old = noise(2_600_000, 1); // five minutes on the phone: the size that used to be refused
    const known = noise(5000, 2);
    const fresh = noise(5000, 3);
    await tab.outbox.transcribe({ data: known, mime: "audio/mp4", surface: "composer" });
    const createdAt = Date.now() - 3 * 86_400_000;
    await bbStore([{ id: "old", audio: old, createdAt }, { id: "known", audio: known, createdAt }, { id: "fresh", audio: fresh, createdAt: Date.now() - 5000 }]);
    await advance(6 * 60_000, 5000); // the page no longer remembers making `known`
    await bbStore([{ id: "fresh", audio: fresh, createdAt: Date.now() - 5000 }]);
    expect(await sweep(tab)).toBe(1);
    await advance(3000);
    const clips = await omni.clips();
    expect(clips).toHaveLength(2);
    const recovered = clips.find((clip) => clip.at === createdAt)!;
    expect(recovered).toMatchObject({ status: "done", saved: true, surface: "composer" });
    expect(sha(omni.stored(recovered.id))).toBe(sha(old));
    // bb's composer shows it with a Retry button, so its text is not offered beside that.
    expect(await tab.outbox.shownByBb(recovered.uid!)).toBe(true);
    expect(await sweep(tab)).toBe(0);
  });

  it("is not created when bb has none, and waits while omni is out of reach", async () => {
    const tab = omni.openTab();
    expect(await sweep(tab)).toBe(0);
    expect((await omni.idb.databases()).map((d) => d.name)).not.toContain("bb-voice-recordings");
    await bbStore([{ id: "old", audio: noise(5000, 1), createdAt: Date.now() - 3_600_000 }]);
    tab.offline();
    await expect(sweep(tab)).rejects.toThrow();
    tab.online();
    expect(await sweep(tab)).toBe(1);
  });
});
