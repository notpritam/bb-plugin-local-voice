import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { useRealtime, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "../../components/ui/button";
import { COARSE_POINTER_INPUT_HEIGHT_CLASS } from "../../components/ui/coarse-pointer-sizing";
import { ConfirmDeleteDialog, ConfirmDeleteDialogContent } from "../../components/ui/confirm-delete-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { EmptyStatePanel } from "../../components/ui/empty-state";
import { Icon } from "../../components/ui/icon";
import { Input } from "../../components/ui/input";
import { Skeleton } from "../../components/ui/skeleton";
import { cn } from "../../lib/utils";
import type { ClipRowDto, TranscriptionMode, recordingRpcContract } from "../rpc";
import { DeviceRecordings } from "./DeviceRecordings";
import { fmtDay, fmtTime } from "./fmt";
import { usePlayer } from "./player";
import { RecordingRow, audioUrl, engineName, type Engine } from "./RecordingRow";
import { useDeviceItems, useRecordings } from "./use-recordings";

const SEARCH_AFTER_MS = 250;

/** Days by the user's calendar. */
export function groupByDay(clips: readonly ClipRowDto[]): { day: string; clips: ClipRowDto[] }[] {
  const groups: { day: string; clips: ClipRowDto[] }[] = [];
  for (const clip of clips) {
    const day = fmtDay(clip.at);
    if (groups.at(-1)?.day === day) groups.at(-1)!.clips.push(clip);
    else groups.push({ day, clips: [clip] });
  }
  return groups;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function useServer() {
  const rpc = useRpc<typeof recordingRpcContract>();
  const [server, setServer] = useState("the server");
  const [mode, setMode] = useState<TranscriptionMode | null>(null);
  const [cleanUpProblem, setCleanUpProblem] = useState<string | null>(null);
  const load = useCallback(
    () =>
      rpc.call("voice_status", null).then(
        (status) => {
          setServer(status.server);
          setMode(status.mode);
          setCleanUpProblem(status.cleanUpProblem);
        },
        () => undefined,
      ),
    [rpc],
  );
  useEffect(() => void load(), [load]);
  useRealtime("voice-status", () => void load());
  const change = useCallback(
    (next: TranscriptionMode) => {
      setMode(next);
      rpc.call("voice_mode", { mode: next }).catch((error: unknown) => {
        setMode((now) => (now === next ? (next === "auto" ? "whisper" : "auto") : now));
        toast.error(`Could not change it: ${message(error)}`);
      });
    },
    [rpc],
  );
  return { server, mode, cleanUpProblem, change };
}

/** Something above the list that is not working. */
function Notice({ role, children, action }: { role: "alert" | "status"; children: ReactNode; action?: ReactNode }) {
  return (
    <div role={role} className="flex items-center justify-between gap-3 rounded-lg border border-border bg-card px-3 py-2 text-sm md:px-4">
      <span className="min-w-0 text-muted-foreground">{children}</span>
      {action}
    </div>
  );
}

function ModePicker({ server, mode, onChange }: { server: string; mode: TranscriptionMode; onChange: (mode: TranscriptionMode) => void }) {
  const whisper = engineName("whisper", server);
  const options = [
    { mode: "auto", label: "ElevenLabs", hint: `${whisper} takes over when it fails.` },
    { mode: "whisper", label: whisper, hint: `The audio stays on ${server}. Slower.` },
  ] as const;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" className={cn(COARSE_POINTER_INPUT_HEIGHT_CLASS, "shrink-0 justify-between gap-1.5 px-3 font-normal")}>
          <span>
            <span className="text-muted-foreground">Transcribe with</span> {mode === "auto" ? "ElevenLabs" : whisper}
          </span>
          <Icon name="ChevronDown" className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle="Transcribe new recordings with">
        {options.map((option) => (
          <DropdownMenuItem key={option.mode} role="menuitemradio" aria-checked={option.mode === mode} onSelect={() => option.mode !== mode && onChange(option.mode)}>
            <Icon name="Check" className={option.mode === mode ? undefined : "invisible"} />
            <span className="grid">
              <span>{option.label}</span>
              <span className="text-muted-foreground">{option.hint}</span>
            </span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RecordingsTab() {
  const rpc = useRpc<typeof recordingRpcContract>();
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(typed.trim()), SEARCH_AFTER_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  const { clips, hasMore, error, refresh, more } = useRecordings(query);
  const { server, mode, cleanUpProblem, change } = useServer();
  const items = useDeviceItems();
  const player = usePlayer();
  /** Asked for just now: shown as under way before the server says so. */
  const [starting, setStarting] = useState<ReadonlySet<number>>(new Set());
  const [deleting, setDeleting] = useState<ClipRowDto | null>(null);

  const transcribe = useCallback(async (clip: ClipRowDto, engine: "auto" | Engine) => {
    const mark = (on: boolean) =>
      setStarting((now) => {
        const next = new Set(now);
        if (on) next.add(clip.id);
        else next.delete(clip.id);
        return next;
      });
    // Another engine's text that is there already only has to be shown.
    const ready = engine !== "auto" && clip.engines.includes(engine);
    if (!ready) mark(true);
    try {
      const result = await rpc.call("clip_transcribe", { id: clip.id, engine, fresh: !ready });
      if (!result.ok) toast.error(result.message);
      refresh();
    } catch (failure) {
      toast.error(`Could not reach ${server}: ${message(failure)}`);
    } finally {
      mark(false);
    }
  }, [rpc, refresh, server]);
  const play = useCallback((clip: ClipRowDto) => player.toggle(String(clip.id), () => audioUrl(clip.id)), [player.toggle]);
  const remove = async (clip: ClipRowDto) => {
    setDeleting(null);
    try {
      const result = await rpc.call("clip_delete", { id: clip.id });
      if (!result.ok) toast.error(result.message);
      refresh();
    } catch (failure) {
      toast.error(`Could not delete it: ${message(failure)}`);
    }
  };

  // What this device is still sending is shown once, with its progress.
  const sending = useMemo(() => new Set(items.map((item) => item.remoteUid)), [items]);
  const groups = useMemo(() => {
    const shown = (clips ?? []).filter((clip) => clip.saved || clip.uid === null || !sending.has(clip.uid));
    return groupByDay(shown.map((clip) => (starting.has(clip.id) ? { ...clip, status: "transcribing" as const, stage: null } : clip)));
  }, [clips, sending, starting]);

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-2 md:flex-row">
        <Input type="search" placeholder="Search" aria-label="Search recordings" value={typed} onChange={(event) => setTyped(event.target.value)} />
        {mode === null ? null : <ModePicker server={server} mode={mode} onChange={change} />}
      </div>
      <DeviceRecordings items={items} player={player} />
      {error !== null ? (
        <Notice
          role="alert"
          action={
            <Button type="button" size="sm" variant="secondary" onClick={refresh}>
              Try again
            </Button>
          }
        >
          Could not reach {server}.
        </Notice>
      ) : cleanUpProblem !== null ? (
        <Notice role="status">Your last text was not cleaned up. {cleanUpProblem}</Notice>
      ) : null}
      {clips === null && error === null ? (
        <div className="space-y-2" aria-label="Loading">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-24" />
          ))}
        </div>
      ) : null}
      {clips !== null && groups.length === 0 && (query !== "" || items.length === 0) ? (
        <EmptyStatePanel>{query === "" ? "No recordings yet. Tap the mic in any message box to make one." : `Nothing matches “${query}”.`}</EmptyStatePanel>
      ) : null}
      {groups.map((group) => (
        <section key={group.day} aria-label={group.day} className="space-y-2">
          <h2 className="text-xs font-medium text-muted-foreground">{group.day}</h2>
          <ul className="divide-y divide-border rounded-lg border border-border bg-card">
            {group.clips.map((clip) => (
              <RecordingRow
                key={clip.id}
                clip={clip}
                server={server}
                playback={player.key === String(clip.id) ? player.playback : null}
                onPlay={play}
                onSeek={player.seek}
                onTranscribe={transcribe}
                onDelete={setDeleting}
              />
            ))}
          </ul>
        </section>
      ))}
      {hasMore ? (
        <div className="text-center">
          <Button type="button" variant="ghost" size="sm" onClick={more}>
            Show older
          </Button>
        </div>
      ) : null}
      <ConfirmDeleteDialog open={deleting !== null} onOpenChange={(open) => !open && setDeleting(null)}>
        {deleting === null ? null : (
          <ConfirmDeleteDialogContent
            title="Delete this recording?"
            description={`This deletes the audio and the text from ${fmtTime(deleting.at)} for good.`}
            confirmLabel="Delete"
            pending={false}
            onConfirm={() => void remove(deleting)}
            onCancel={() => setDeleting(null)}
          />
        )}
      </ConfirmDeleteDialog>
    </div>
  );
}
