// The device side under test: the real outbox and the real server code, joined by a
// line that can fail in every way, in tabs that can be killed.
import { createHash } from "node:crypto";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { vi } from "vitest";
import { createIdbStore, type DeviceStore } from "./device-store";
import type { ClipRowDto, OfferDto } from "./insights/rpc";
import { Outbox } from "./outbox";
import { abortError, type RpcTransport } from "./rec-client";
import plugin from "./server";

globalThis.IDBKeyRange = IDBKeyRange;

export const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
/** Audio nobody could mistake for another recording's. */
export function noise(bytes: number, seed: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes);
  let x = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < bytes; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    out[i] = x & 255;
  }
  return out;
}

/** The real one, also while a test pretends the time. */
const realTimeout = globalThis.setTimeout;
/** Let real work (blobs, hashes on their own thread, the fake IndexedDB) finish. */
export async function settle(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>((resolve) => realTimeout(resolve, 1));
    for (let turn = 0; turn < 4; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
/** Move the clock (fake timers) and let everything react on the way. */
export async function advance(ms: number, step = 250): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    vi.advanceTimersByTime(Math.min(step, left));
    await settle(1);
  }
  await settle();
}

type Job = { id: string; data: Buffer[] };
type HostCall = { method: string; input: Record<string, any> };

export async function createOmni() {
  const jobs = new Map<string, Job>();
  /** What the pretend speech engines do with a recording. */
  const engine = {
    text: (audio: Buffer) => `${audio.length} bytes`,
    /** Set to make every transcription fail. */
    failure: null as string | null,
    delayMs: 0,
    heard: [] as { id: string; audio: Buffer }[],
  };
  let signals = Promise.resolve();
  const answer = (job: Job) => {
    if (!jobs.delete(job.id)) return;
    const audio = Buffer.concat(job.data);
    engine.heard.push({ id: job.id, audio });
    const payload =
      engine.failure !== null
        ? { ok: false, id: job.id, at: Date.now(), code: "asr_failed", message: engine.failure }
        : {
            ok: true, id: job.id, at: Date.now(), engine: "scribe", model: "scribe_v2", language: "English", durationMs: 4000,
            rawText: engine.text(audio), text: engine.text(audio), polished: false, translated: false, asrMs: 1, polishMs: null, chunks: 1, note: null,
          };
    signals = signals.then(() => harness.behavior.experimental_emitHostSignal("host-1", "rec", payload)).then(() => undefined, () => undefined);
  };
  const hostRpc = vi.fn(async ({ method, input }: HostCall) => {
    if (method === "recStart") jobs.set(input.id, { id: input.id, data: [] });
    if (method === "recAppend") jobs.get(input.id)?.data.push(Buffer.from(input.data, "base64"));
    if (method === "recCancel") jobs.delete(input.id);
    if (method === "recActive") return { ids: [...jobs.keys()] };
    if (method === "recFinish") {
      const job = jobs.get(input.id);
      if (job === undefined) return { ok: false, message: "unknown job" };
      if (engine.delayMs > 0) setTimeout(() => answer(job), engine.delayMs);
      else setImmediate(() => answer(job));
    }
    return { ok: true };
  });
  const { bb, harness } = createFakePluginHost({
    pluginId: "local-voice",
    experimental_hostEntry: true,
    sdk: { system: { config: async () => ({ primaryHostId: "host-1" }) }, plugins: { experimental_discoverRpc: async () => [] } },
    experimental_callHostRpc: hostRpc as never,
  });
  await plugin(bb);

  const line = {
    /** Requests fail at once. */
    up: true,
    /** Requests vanish and nothing says so. */
    dead: false,
    /** This many replies get lost after omni did its part. */
    loseReplies: 0,
    /** Answer instead of omni. */
    intercept: null as ((method: string, input: any) => unknown) | null,
    /** Every request that reached omni. */
    log: [] as { method: string; input: any; keepalive: boolean; bytes: number }[],
  };
  const direct = (method: string, input: unknown) => harness.behavior.callRpc(method, input) as Promise<any>;
  function transport(alive: () => boolean): RpcTransport {
    return {
      call: (method, input, { signal, keepalive = false } = {}) =>
        new Promise((resolve, reject) => {
          if (signal?.aborted) return reject(abortError());
          signal?.addEventListener("abort", () => reject(abortError()), { once: true });
          if (!alive() || line.dead) return;
          if (!line.up) return reject(new TypeError("Load failed"));
          const body = JSON.stringify(input);
          const sent = JSON.parse(body);
          line.log.push({ method, input: sent, keepalive, bytes: body.length });
          const instead = line.intercept?.(method, sent);
          void Promise.resolve(instead ?? direct(method, sent)).then((result) => {
            if (!alive()) return;
            if (line.loseReplies > 0) {
              line.loseReplies -= 1;
              reject(new TypeError("The network connection was lost."));
            } else resolve(result as never);
          }, reject);
        }),
    };
  }

  // ---- the browser: its storage and locks outlive its tabs
  const idb = new IDBFactory();
  const locks = new Map<string, Tab>();

  class Tab {
    alive = true;
    private readonly ending = new AbortController();
    readonly win: Window & typeof globalThis;
    readonly rpc: RpcTransport;
    readonly store: DeviceStore;
    outbox: Outbox;

    constructor(o: { store?: DeviceStore; globals?: object } = {}) {
      this.rpc = transport(() => this.alive);
      this.win = Object.assign(new EventTarget(), {
        navigator: { onLine: true, locks: this.lockManager() },
        document: Object.assign(new EventTarget(), { visibilityState: "visible" }),
        location: { origin: "https://bb.local" },
        matchMedia: () => ({ matches: true }),
        setInterval: (work: () => void, ms: number) => setInterval(() => this.alive && work(), ms),
        clearInterval: (id: never) => clearInterval(id),
        indexedDB: idb,
        ...o.globals,
      }) as never;
      this.store = this.whileAlive(o.store ?? createIdbStore(idb));
      this.outbox = this.newOutbox();
      this.outbox.start(this.ending.signal);
    }
    /** What a plugin reload does: a new outbox in the same page. */
    newOutbox(): Outbox {
      return new Outbox({ rpc: this.rpc, store: this.store, win: this.win });
    }
    private lockManager(): Pick<LockManager, "request"> {
      return {
        request: (async (name: string, a: any, b: any) => {
          const work = b ?? a;
          if (!this.alive) return new Promise(() => undefined);
          if (locks.has(name)) return a.ifAvailable ? work(null) : new Promise(() => undefined);
          locks.set(name, this);
          try {
            return await work({ name });
          } finally {
            if (locks.get(name) === this) locks.delete(name);
          }
        }) as never,
      };
    }
    /** A dead page writes nothing more. */
    private whileAlive(store: DeviceStore): DeviceStore {
      return new Proxy(store, {
        get: (target, key) => (...args: unknown[]) => (this.alive ? (target[key as keyof DeviceStore] as (...a: unknown[]) => unknown)(...args) : new Promise(() => undefined)),
      });
    }
    /** The tab is closed by force: no event, no last word. */
    kill(): void {
      this.alive = false;
      this.ending.abort();
      for (const [name, owner] of locks) if (owner === this) locks.delete(name);
    }
    offline(): void {
      line.up = false;
      (this.win.navigator as { onLine: boolean }).onLine = false;
      this.win.dispatchEvent(new Event("offline"));
    }
    online(): void {
      line.up = true;
      line.dead = false;
      (this.win.navigator as { onLine: boolean }).onLine = true;
      this.win.dispatchEvent(new Event("online"));
    }
    hide(): void {
      (this.win.document as { visibilityState: string }).visibilityState = "hidden";
      this.win.document.dispatchEvent(new Event("visibilitychange"));
    }
    show(): void {
      (this.win.document as { visibilityState: string }).visibilityState = "visible";
      this.win.document.dispatchEvent(new Event("visibilitychange"));
    }
  }
  const tabs: Tab[] = [];

  return {
    line,
    engine,
    call: direct,
    idb,
    openTab(o?: ConstructorParameters<typeof Tab>[0]): Tab {
      const tab = new Tab(o);
      tabs.push(tab);
      return tab;
    },
    async clips(): Promise<ClipRowDto[]> {
      return (await direct("history_list", { before: null, limit: 200, query: null })).clips;
    },
    async offers(): Promise<OfferDto[]> {
      return (await direct("rec_offers", null)).offers;
    },
    /** The audio in omni's database, as it lies there. */
    stored(id: number): Buffer {
      const rows = bb.storage.database().prepare("SELECT data FROM clip_audio WHERE clip_id = ? ORDER BY seq").all(id) as { data: Buffer }[];
      return Buffer.concat(rows.map((row) => row.data));
    },
    /** The format omni noted for a recording. */
    mime(id: number): string {
      return (bb.storage.database().prepare("SELECT mime FROM clips WHERE id = ?").get(id) as { mime: string }).mime;
    },
    /** A disk error: one byte of the first slice flips. */
    damage(id: number): void {
      const db = bb.storage.database();
      const { data } = db.prepare("SELECT data FROM clip_audio WHERE clip_id = ? AND seq = 0").get(id) as { data: Buffer };
      data[0] = data[0]! ^ 255;
      db.prepare("UPDATE clip_audio SET data = ? WHERE clip_id = ? AND seq = 0").run(data, id);
    },
    methods: () => line.log.map((l) => l.method),
    harness,
    async close(): Promise<void> {
      for (const tab of tabs) tab.kill();
      await signals;
      await harness.lifecycle.dispose();
    },
  };
}
export type Omni = Awaited<ReturnType<typeof createOmni>>;
export type Tab = ReturnType<Omni["openTab"]>;
