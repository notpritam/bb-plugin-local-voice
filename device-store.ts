// The copy of a recording that stays on this device until the server has all of it.
// Every slice is written the moment the recorder hands it over, so a closed
// tab, a crash or a dead network leaves at most the last quarter second behind.
import type { Surface } from "./rec-client";

/** A recording kept here: its slices are numbered 0 … `slices - 1`. */
export interface DeviceRecording {
  uid: string;
  /** The id the server knows it by; differs from `uid` only when it had to be sent again from scratch. */
  remoteUid: string;
  surface: Surface;
  mime: string;
  startedAt: number;
  slices: number;
  bytes: number;
  /** How it ended; null while recording, and for one whose page died. */
  ended: "stopped" | "cancelled" | null;
  updatedAt: number;
}
export interface DeviceSlice {
  seq: number;
  data: Uint8Array<ArrayBuffer>;
}

export interface DeviceStore {
  /** Save the recording's state and these slices with it, all or nothing. */
  save(recording: DeviceRecording, slices: readonly DeviceSlice[]): Promise<void>;
  list(): Promise<DeviceRecording[]>;
  /** The slices in order, up to the first gap. */
  slices(uid: string): Promise<Uint8Array<ArrayBuffer>[]>;
  remove(uid: string): Promise<void>;
  /** Files taken over from bb's own store of failed recordings. */
  isTaken(id: string): Promise<boolean>;
  markTaken(id: string): Promise<void>;
}

const DB_NAME = "local-voice-recordings";
const DB_VERSION = 1;

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("The browser's storage gave up."));
    tx.onerror = () => reject(tx.error ?? new Error("The browser's storage failed."));
  });
}
function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("The browser's storage failed."));
  });
}

export function createIdbStore(factory: IDBFactory): DeviceStore {
  let opening: Promise<IDBDatabase> | null = null;

  function open(): Promise<IDBDatabase> {
    opening ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("recordings", { keyPath: "uid" });
        db.createObjectStore("slices", { keyPath: ["uid", "seq"] });
        db.createObjectStore("taken", { keyPath: "id" });
      };
      request.onsuccess = () => {
        const db = request.result;
        const forget = () => {
          opening = null;
        };
        db.onclose = forget;
        db.onversionchange = () => {
          db.close();
          forget();
        };
        resolve(db);
      };
      request.onerror = () => reject(request.error ?? new Error("The browser's storage could not be opened."));
      request.onblocked = () => reject(new Error("The browser's storage is in use by an older page."));
    });
    opening.catch(() => {
      opening = null;
    });
    return opening;
  }

  /** An iPhone drops the connection while the app is in the background: open it again once. */
  async function use<T>(work: (db: IDBDatabase) => Promise<T>): Promise<T> {
    try {
      return await work(await open());
    } catch {
      opening = null;
      return work(await open());
    }
  }
  const all = (uid: string) => IDBKeyRange.bound([uid, 0], [uid, Number.MAX_SAFE_INTEGER]);

  return {
    save: (recording, slices) =>
      use(async (db) => {
        // "strict": on the disk before it counts, so a dead battery does not take it either.
        const tx = db.transaction(["recordings", "slices"], "readwrite", { durability: "strict" });
        const finished = done(tx);
        for (const slice of slices) tx.objectStore("slices").put({ uid: recording.uid, seq: slice.seq, data: slice.data.slice().buffer });
        tx.objectStore("recordings").put({ ...recording });
        await finished;
      }),
    list: () => use((db) => result(db.transaction("recordings").objectStore("recordings").getAll() as IDBRequest<DeviceRecording[]>)),
    slices: (uid) =>
      use(async (db) => {
        const rows = await result(db.transaction("slices").objectStore("slices").getAll(all(uid)) as IDBRequest<{ seq: number; data: ArrayBuffer }[]>);
        const gap = rows.findIndex((row, i) => row.seq !== i);
        return (gap < 0 ? rows : rows.slice(0, gap)).map((row) => new Uint8Array(row.data));
      }),
    remove: (uid) =>
      use(async (db) => {
        const tx = db.transaction(["recordings", "slices"], "readwrite");
        const finished = done(tx);
        tx.objectStore("slices").delete(all(uid));
        tx.objectStore("recordings").delete(uid);
        await finished;
      }),
    isTaken: (id) => use(async (db) => (await result(db.transaction("taken").objectStore("taken").getKey(id))) !== undefined),
    markTaken: (id) =>
      use(async (db) => {
        const tx = db.transaction("taken", "readwrite");
        const finished = done(tx);
        tx.objectStore("taken").put({ id });
        await finished;
      }),
  };
}

/** For a browser without storage: the recording lives in this page only, and still goes up as it is made. */
export function createMemoryStore(): DeviceStore {
  const recordings = new Map<string, DeviceRecording>();
  const slices = new Map<string, Map<number, Uint8Array<ArrayBuffer>>>();
  const taken = new Set<string>();
  return {
    async save(recording, added) {
      recordings.set(recording.uid, { ...recording });
      const own = slices.get(recording.uid) ?? new Map<number, Uint8Array<ArrayBuffer>>();
      slices.set(recording.uid, own);
      for (const slice of added) own.set(slice.seq, slice.data);
    },
    list: async () => [...recordings.values()].map((r) => ({ ...r })),
    async slices(uid) {
      const own = slices.get(uid);
      const out: Uint8Array<ArrayBuffer>[] = [];
      for (let seq = 0; own?.has(seq); seq += 1) out.push(own.get(seq)!);
      return out;
    },
    async remove(uid) {
      recordings.delete(uid);
      slices.delete(uid);
    },
    isTaken: async (id) => taken.has(id),
    markTaken: async (id) => void taken.add(id),
  };
}

export function createDeviceStore(win: Window & typeof globalThis = window): DeviceStore {
  try {
    if (win.indexedDB) return createIdbStore(win.indexedDB);
  } catch {
    // blocked by the browser's settings
  }
  return createMemoryStore();
}
