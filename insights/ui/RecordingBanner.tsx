// Above the composer: recordings nobody is waiting for any more (the page died, or
// the server was out of reach), from "still on this device" to the text they turned into.
// Recordings bb's composer shows itself, with its Retry button, are left out.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useBbNavigate, useComposer, useRealtime, useRealtimeConnectionState, useRpc } from "@get-bb/plugin-sdk/app";
import { voiceClient } from "../../client";
import { Button } from "../../components/ui/button";
import { Icon } from "../../components/ui/icon";
import type { DeviceItem } from "../../outbox";
import { markSeen } from "../../rec-client";
import type { MakingDto, OfferDto, recordingRpcContract } from "../rpc";
import { fmtTime } from "./fmt";
import { useDeviceItems } from "./use-recordings";

/** The server offers a text only once the page that asked for it has had time to use it (OFFER_AFTER_MS on the server). */
const SETTLED_MS = 9000;

/** Tells which of these recordings bb does not show on this device; until that is known, none. */
function useNotShownByBb(uids: readonly string[]): (uid: string) => boolean {
  const { outbox } = voiceClient();
  const [shown, setShown] = useState<ReadonlyMap<string, boolean>>(new Map());
  const unknown = uids.filter((uid) => !shown.has(uid)).join(" ");
  useEffect(() => {
    if (unknown === "") return;
    let live = true;
    void Promise.all(unknown.split(" ").map(async (uid) => [uid, await outbox.shownByBb(uid)] as const)).then((answers) => {
      if (live) setShown((now) => new Map([...now, ...answers]));
    });
    return () => {
      live = false;
    };
  }, [outbox, unknown]);
  return (uid) => shown.get(uid) === false;
}

/** What the server has for the user: texts to insert, and recordings that will have one. */
function useLeft(): { offers: OfferDto[]; making: MakingDto[]; refresh: () => Promise<void>; drop: (id: number) => void } {
  const rpc = useRpc<typeof recordingRpcContract>();
  const [left, setLeft] = useState<{ offers: OfferDto[]; making: MakingDto[] }>({ offers: [], making: [] });
  const used = useRef(new Set<number>());
  const turn = useRef({ asked: 0, shown: 0 });
  const refresh = useCallback(async () => {
    const mine = ++turn.current.asked;
    const answer = await rpc.call("rec_offers", null).catch(() => null);
    // A slow answer must not undo a newer one.
    if (answer === null || mine < turn.current.shown) return;
    turn.current.shown = mine;
    setLeft({ offers: answer.offers.filter((offer) => !used.current.has(offer.id)), making: answer.making });
  }, [rpc]);
  useEffect(() => void refresh(), [refresh]);
  const connection = useRealtimeConnectionState();
  useEffect(() => {
    if (connection === "connected") void refresh();
  }, [connection, refresh]);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  useRealtime("voice-history", (payload) => {
    const status = (payload as { status?: unknown } | null)?.status;
    if (status === "recording") return;
    void refresh();
    if (status !== "done") return;
    // Not offered yet if a page asked for it. Should that page not use it, it is offered then.
    clearTimeout(timer.current);
    timer.current = setTimeout(refresh, SETTLED_MS);
  });
  const drop = useCallback((id: number) => {
    used.current.add(id);
    setLeft((now) => ({ ...now, offers: now.offers.filter((offer) => offer.id !== id) }));
  }, []);
  return { ...left, refresh, drop };
}

/** The recording that left this device a moment ago, until the server has said what became of it. */
function useSent(item: DeviceItem | undefined, refresh: () => Promise<void>): DeviceItem | undefined {
  const [sent, setSent] = useState<DeviceItem>();
  const last = useRef<DeviceItem>(undefined);
  useLayoutEffect(() => {
    if (item === undefined && last.current !== undefined) {
      setSent(last.current);
      void refresh().then(() => setSent(undefined));
    }
    last.current = item;
  }, [item, refresh]);
  return sent;
}

/** The same row bb draws for a recording it got no text for. */
function BannerRow({ title, detail, children, onClose }: { title: string; detail: string; children: ReactNode; onClose?: () => void }) {
  return (
    <div role="group" aria-label={title} className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-1 rounded-lg bg-muted py-1 pl-2.5 pr-1 md:flex">
      <Icon name="Mic" className="size-3.5 shrink-0 text-muted-foreground" />
      <p className="flex min-w-0 flex-1 overflow-hidden whitespace-nowrap px-1 text-xs">
        <span className="shrink-0">{title}</span>
        <span className="min-w-0 truncate text-muted-foreground">&nbsp;· {detail}</span>
      </p>
      {onClose === undefined ? (
        <span className="size-7 max-md:pointer-coarse:size-8 md:hidden" />
      ) : (
        <Button type="button" size="icon" variant="ghost" aria-label="Dismiss" onClick={onClose} className="size-7 shrink-0 rounded-md p-0 text-muted-foreground max-md:pointer-coarse:size-8 md:order-last">
          <Icon name="X" className="size-3.5" />
        </Button>
      )}
      <div className="col-start-2 flex items-center gap-1 pb-0.5 md:contents">{children}</div>
    </div>
  );
}
const ACTION_CLASS = "h-7 shrink-0 px-2.5 max-md:pointer-coarse:h-8";
const titleOf = (count: number, at: number) => (count === 1 ? `Recorded at ${fmtTime(at)}` : `${count} recordings`);

export function RecordingBanner() {
  const { rpc, outbox } = voiceClient();
  const composer = useComposer();
  const navigate = useBbNavigate();
  const items = useDeviceItems();
  const left = useLeft();
  /** Closed while they had no text. The text is offered all the same. */
  const [closed, setClosed] = useState<ReadonlySet<number>>(new Set());

  const unattended = items.filter((item) => !item.attended);
  const isOurs = useNotShownByBb([...unattended.map((item) => item.remoteUid), ...[...left.offers, ...left.making].map((row) => row.uid)]);
  // What this device is still sending, or still recording, is not over yet, whatever the server made of its first part.
  const isOver = (row: { uid: string }) => isOurs(row.uid) && !items.some((item) => item.remoteUid === row.uid);
  const [offer, ...others] = left.offers.filter(isOver);
  const waiting = unattended.filter((item) => isOurs(item.remoteUid));
  const making = left.making.filter((row) => isOver(row) && !closed.has(row.id));
  const sent = useSent(waiting[0], left.refresh);

  const open = (
    <Button type="button" size="sm" variant="ghost" className={`${ACTION_CLASS} text-muted-foreground`} onClick={() => navigate.toPluginPanel("voice")}>
      {others.length === 0 ? "Recordings" : others.length === 1 ? "1 more recording" : `${others.length} more recordings`}
    </Button>
  );
  if (offer !== undefined) {
    const done = () => {
      left.drop(offer.id);
      void markSeen(rpc, offer.id);
    };
    return (
      <BannerRow title={titleOf(1, offer.at)} detail={offer.text} onClose={done}>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className={ACTION_CLASS}
          onClick={() => {
            composer.insert(offer.text, { at: "end", block: !composer.isEmpty });
            composer.focus();
            done();
          }}
        >
          Insert
        </Button>
        {open}
      </BannerRow>
    );
  }
  if (waiting.length > 0) {
    const stuck = waiting.find((item) => item.state === "waiting");
    return (
      <BannerRow title={titleOf(waiting.length, waiting[0]!.startedAt)} detail={stuck === undefined ? "Uploading…" : `Safe ${outbox.here}. ${stuck.trouble ?? "Uploads when the connection is back."}`}>
        {open}
      </BannerRow>
    );
  }
  const busy = making.filter((row) => row.nextTryAt === null);
  if (sent !== undefined || busy.length > 0) {
    return (
      <BannerRow title={sent !== undefined ? titleOf(1, sent.startedAt) : titleOf(busy.length, busy[0]!.at)} detail="Transcribing…">
        {open}
      </BannerRow>
    );
  }
  if (making.length === 0) return null;
  return (
    <BannerRow
      title={titleOf(making.length, making[0]!.at)}
      detail={`No text yet. Next try at ${fmtTime(Math.min(...making.map((row) => row.nextTryAt!)))}.`}
      onClose={() => setClosed(new Set([...closed, ...making.map((row) => row.id)]))}
    >
      {open}
    </BannerRow>
  );
}
