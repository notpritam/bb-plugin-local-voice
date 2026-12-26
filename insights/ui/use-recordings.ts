// What the recordings page shows: the server's list, kept fresh, and what is still on this device.
import { useCallback, useEffect, useRef, useState } from "react";
import { useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { voiceClient } from "../../client";
import type { DeviceItem } from "../../outbox";
import type { ClipRowDto, recordingRpcContract } from "../rpc";

const PAGE = 50;
/** The most the server sends at once. */
const MOST = 200;

export interface RecordingList {
  /** Null until the first answer. */
  clips: ClipRowDto[] | null;
  hasMore: boolean;
  /** Why the list may be out of date. */
  error: string | null;
  refresh: () => void;
  more: () => void;
}

/** Newest first. Changes on the server come in by themselves, and pages loaded earlier stay. */
export function useRecordings(query: string): RecordingList {
  const rpc = useRpc<typeof recordingRpcContract>();
  const [list, setList] = useState<{ clips: ClipRowDto[] | null; hasMore: boolean; error: string | null }>({ clips: null, hasMore: false, error: null });
  const loader = useRef({ refresh: () => {}, more: () => {} });

  useEffect(() => {
    let live = true;
    let clips: ClipRowDto[] = [];
    let hasMore = false;
    let refreshing = false;
    let again = false;
    let paging = false;
    const page = (before: number | null, limit: number) => rpc.call("history_list", { before, limit, query: query === "" ? null : query });
    const show = (next: ClipRowDto[], more: boolean) => {
      if (!live) return;
      // A row that did not change stays the same object, so it is not drawn again.
      const before = new Map(clips.map((c) => [c.id, c]));
      const same = (c: ClipRowDto) => JSON.stringify(c) === JSON.stringify(before.get(c.id));
      [clips, hasMore] = [next.map((c) => (same(c) ? before.get(c.id)! : c)), more];
      setList({ clips, hasMore, error: null });
    };
    const failed = (error: unknown) => {
      if (live) setList((now) => ({ ...now, error: error instanceof Error ? error.message : String(error) }));
    };
    const refresh = async () => {
      again = true;
      if (refreshing) return;
      refreshing = true;
      while (again && live) {
        again = false;
        try {
          const fresh = await page(null, Math.min(MOST, Math.max(PAGE, clips.length)));
          const end = fresh.hasMore ? fresh.clips.at(-1)!.at : -1;
          const older = clips.filter((c) => c.at < end);
          show([...fresh.clips, ...older], older.length > 0 ? hasMore : fresh.hasMore);
        } catch (error) {
          failed(error);
        }
      }
      refreshing = false;
    };
    const more = async () => {
      if (paging || clips.length === 0) return;
      paging = true;
      try {
        const next = await page(clips.at(-1)!.at, PAGE);
        const end = clips.at(-1)!.at;
        show([...clips, ...next.clips.filter((c) => c.at < end)], next.hasMore);
      } catch (error) {
        failed(error);
      }
      paging = false;
    };
    loader.current = { refresh: () => void refresh(), more: () => void more() };
    void refresh();
    return () => {
      live = false;
    };
  }, [rpc, query]);

  useRealtime("voice-history", () => loader.current.refresh());
  // Changes made while the connection was down are not announced again.
  const connection = useRealtimeConnectionState();
  const before = useRef(connection);
  useEffect(() => {
    if (connection === "connected" && before.current !== "connected") loader.current.refresh();
    before.current = connection;
  }, [connection]);

  const refresh = useCallback(() => loader.current.refresh(), []);
  const more = useCallback(() => loader.current.more(), []);
  return { ...list, refresh, more };
}

/** What the server does not have in full yet, as far as this device knows. */
export function useDeviceItems(): DeviceItem[] {
  const { outbox } = voiceClient();
  const [items, setItems] = useState(() => outbox.items());
  const waiting = items.length > 0;
  useEffect(() => {
    const look = () => setItems((now) => (now.length === 0 && outbox.items().length === 0 ? now : outbox.items()));
    look();
    // A recording made before the plugin was reloaded reports to the copy that made it.
    const timer = waiting ? setInterval(look, 1000) : undefined;
    const stop = outbox.subscribe(look);
    return () => {
      stop();
      clearInterval(timer);
    };
  }, [outbox, waiting]);
  return items;
}
