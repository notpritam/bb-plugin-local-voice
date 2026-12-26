// bb keeps a recording it got no text for in its own store on the device, until
// somebody presses Retry or Discard in that thread's composer. This copies those
// to the server, so they end up in Recordings too. bb's own copies stay where they are.
import type { DeviceStore } from "./device-store";
import type { Outbox } from "./outbox";
import { sha256Hex } from "./rec-client";

const DB_NAME = "bb-voice-recordings";
const STORE_NAME = "recordings";
/** Younger ones are still being worked on by bb and the bridge. */
const SETTLED_MS = 2 * 60_000;

interface Leftover {
  id: string;
  audio: ArrayBuffer;
  mimeType: string;
  createdAt: number;
}

function isLeftover(row: unknown): row is Leftover {
  const r = row as Partial<Leftover> | null;
  return typeof r?.id === "string" && typeof r.createdAt === "number" && Object.prototype.toString.call(r.audio) === "[object ArrayBuffer]" && r.audio!.byteLength > 0;
}

/** Everything in bb's store; it is never created or changed from here. */
function read(factory: IDBFactory): Promise<Leftover[]> {
  return new Promise((resolve, reject) => {
    const request = factory.open(DB_NAME);
    // It does not exist yet: leave it to bb to make it.
    request.onupgradeneeded = () => request.transaction?.abort();
    request.onerror = () => resolve([]);
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.close();
        resolve([]);
        return;
      }
      const rows = db.transaction(STORE_NAME).objectStore(STORE_NAME).getAll();
      rows.onsuccess = () => {
        db.close();
        resolve((rows.result as unknown[]).filter(isLeftover));
      };
      rows.onerror = () => {
        db.close();
        reject(rows.error ?? new Error("bb's recordings could not be read."));
      };
    };
  });
}

/** Throws when the server is out of reach; whatever is left is taken the next time. */
export async function takeLeftovers(d: { factory: IDBFactory; outbox: Outbox; store: DeviceStore; now?: () => number }): Promise<number> {
  const now = (d.now ?? (() => Date.now()))();
  let taken = 0;
  for (const row of await read(d.factory)) {
    if (now - row.createdAt < SETTLED_MS || (await d.store.isTaken(row.id))) continue;
    const data = new Uint8Array(row.audio.slice(0));
    const known = (await d.outbox.claim(data.length)) !== null || (await d.outbox.find(await sha256Hex(data))) !== null;
    if (!known) {
      const recording = await d.outbox.take({ data, mime: row.mimeType || "audio/webm", surface: "composer", startedAt: row.createdAt });
      d.outbox.bbHas(recording.remoteUid);
      recording.close("interrupted");
      taken += 1;
    }
    await d.store.markTaken(row.id);
  }
  return taken;
}
