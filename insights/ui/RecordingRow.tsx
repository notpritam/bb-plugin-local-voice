import { memo } from "react";
import { experimental_copyToClipboard as copyToClipboard, experimental_saveFile as saveFile } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { PLUGIN_ID } from "../../client";
import { ActivityMotion } from "../../components/ui/activity-motion";
import { Button } from "../../components/ui/button";
import { COARSE_POINTER_CHILD_ICON_BUTTON_CLASS, COARSE_POINTER_TOOLBAR_ACTION_BUTTON_CLASS } from "../../components/ui/coarse-pointer-sizing";
import { CopyIconButton, useCopiedFeedback } from "../../components/ui/copy-button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { ExpandableText } from "../../components/ui/expandable-text";
import { Icon } from "../../components/ui/icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip";
import { cn } from "../../lib/utils";
import type { ClipRowDto } from "../rpc";
import { fmtClock, fmtDate, fmtTime, recordingName } from "./fmt";
import { PlayerBar, type Playback } from "./player";

export type Engine = ClipRowDto["engines"][number];
const ENGINES: readonly Engine[] = ["scribe", "whisper"];
/** A recording the user threw away goes after this long (DISCARDED_DAYS on the server). */
const DISCARDED_MS = 7 * 86_400_000;

export function engineName(engine: Engine, server: string): string {
  return engine === "scribe" ? "ElevenLabs" : `Whisper on ${server}`;
}
/** Served from bb's own origin, so the address is relative. */
export function audioUrl(id: number, download?: string): string {
  return `/api/v1/plugins/${PLUGIN_ID}/http/clip-audio?id=${id}${download === undefined ? "" : `&download=${encodeURIComponent(download)}`}`;
}

export interface Status {
  tone: "busy" | "problem" | "quiet";
  text: string;
  /** Why, and what happens next. */
  detail?: string;
}
/** One line on where a recording stands; null when its text says it all. */
export function statusOf(clip: ClipRowDto, server: string): Status | null {
  if (clip.status === "recording") return { tone: "busy", text: "Recording…" };
  if (clip.status === "transcribing") {
    if (clip.stage === null) return { tone: "busy", text: "Transcribing…" };
    const engine = engineName(clip.stage.engine, server);
    return { tone: "busy", text: clip.stage.why === null ? `Transcribing with ${engine}…` : `${clip.stage.why} Trying ${engine}…` };
  }
  if (clip.status === "kept") {
    if (clip.endReason === "cancelled") return { tone: "quiet", text: `Discarded. Kept until ${fmtDate(clip.at + DISCARDED_MS)}.` };
    return { tone: "quiet", text: clip.error ?? "Not transcribed." };
  }
  if (clip.status === "failed") {
    const next = clip.nextTryAt === null ? "" : `Next try at ${fmtTime(clip.nextTryAt)}.`;
    return { tone: "problem", text: "No text yet.", detail: `${clip.error ?? ""} ${next}`.trim() };
  }
  if (clip.error !== null) return { tone: "problem", text: "The last try failed.", detail: clip.error };
  if (!clip.saved) return { tone: "quiet", text: "Only part of it is here. The rest uploads when that device is back." };
  if (clip.note !== null) return { tone: "quiet", text: clip.note };
  return clip.text === "" ? { tone: "quiet", text: "No speech in this one." } : null;
}

export function IconAction({ label, icon, onClick, className }: { label: string; icon: string; onClick: () => void; className?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button type="button" variant="ghost" size="icon" aria-label={label} onClick={onClick} className={cn(COARSE_POINTER_CHILD_ICON_BUTTON_CLASS, "text-muted-foreground", className)}>
          <Icon name={icon} />
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function CopyAction({ text }: { text: string }) {
  const { copied, markCopied } = useCopiedFeedback();
  const copy = async () => {
    if (await copyToClipboard({ text })) markCopied();
    else toast.error("Could not copy.");
  };
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <CopyIconButton copied={copied} label="Copy the text" onCopy={() => void copy()} className={cn(COARSE_POINTER_CHILD_ICON_BUTTON_CLASS, "rounded-md hover:bg-state-hover")} iconClassName="size-4 max-md:pointer-coarse:size-5" />
      </TooltipTrigger>
      <TooltipContent>{copied ? "Copied" : "Copy the text"}</TooltipContent>
    </Tooltip>
  );
}

/** Whose text is shown. The other engine's comes back at once if it has one, and is made otherwise. */
function EnginePicker({ clip, server, onPick }: { clip: ClipRowDto; server: string; onPick: (engine: Engine) => void }) {
  const shown = ENGINES.find((engine) => engine === clip.engine && clip.engines.includes(engine));
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="ghost" size="sm" aria-label="Transcribe with another engine" className={cn(COARSE_POINTER_TOOLBAR_ACTION_BUTTON_CLASS, "gap-1 text-muted-foreground")}>
          {shown === undefined ? "Engine" : shown === "scribe" ? "ElevenLabs" : "Whisper"}
          <Icon name="ChevronDown" className="size-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" mobileTitle="Transcribe with">
        {ENGINES.map((engine) => (
          <DropdownMenuItem key={engine} role="menuitemradio" aria-checked={engine === shown} onSelect={() => engine !== shown && onPick(engine)}>
            <Icon name="Check" className={engine === shown ? undefined : "invisible"} />
            {engineName(engine, server)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function StatusLine({ tone, text, detail }: Status) {
  return (
    <p role={tone === "busy" ? "status" : undefined} className="flex items-start gap-1.5 text-sm text-muted-foreground">
      {tone === "busy" ? <ActivityMotion motion="spin" icon="Spinner" iconClassName="mt-0.5 size-4" aria-hidden /> : null}
      <span className="min-w-0 break-words">
        {tone === "problem" ? <span className="text-destructive">{text}</span> : text}
        {detail === undefined || detail === "" ? null : ` ${detail}`}
      </span>
    </p>
  );
}

export interface RecordingRowProps {
  clip: ClipRowDto;
  server: string;
  /** Null unless this one is in the player. */
  playback: Playback | null;
  onPlay: (clip: ClipRowDto) => void;
  onSeek: (seconds: number) => void;
  onTranscribe: (clip: ClipRowDto, engine: "auto" | Engine) => void;
  onDelete: (clip: ClipRowDto) => void;
}

/** The player ticks several times a second and lists get long: a row is drawn again only when it changes. */
export const RecordingRow = memo(function RecordingRow({ clip, server, playback, onPlay, onSeek, onTranscribe, onDelete }: RecordingRowProps) {
  const status = statusOf(clip, server);
  const audio = clip.audioBytes > 0;
  const settled = clip.status !== "recording" && clip.status !== "transcribing";
  const download = () => {
    const name = recordingName(clip.at);
    void saveFile({ fileName: `${name}.m4a`, url: audioUrl(clip.id, name) });
  };
  return (
    <li data-clip-id={clip.id} data-status={clip.status} className="space-y-1.5 px-3 py-3 md:px-4">
      <p className="text-xs tabular-nums text-muted-foreground">
        <time dateTime={new Date(clip.at).toISOString()}>{fmtTime(clip.at)}</time>
        {clip.durationMs > 0 ? ` · ${fmtClock(clip.durationMs)}` : ""}
      </p>
      {clip.text === "" ? null : <ExpandableText className="whitespace-pre-wrap text-sm leading-relaxed">{clip.text}</ExpandableText>}
      {status === null ? null : <StatusLine {...status} />}
      {settled || audio ? (
        <div className="-ml-2 flex flex-wrap items-center gap-0.5">
          {settled && audio && clip.engines.length === 0 ? (
            <Button type="button" size="sm" variant="secondary" className={cn(COARSE_POINTER_TOOLBAR_ACTION_BUTTON_CLASS, "ml-2 mr-1 bg-secondary px-3")} onClick={() => onTranscribe(clip, "auto")}>
              {clip.status === "failed" ? "Try again" : "Transcribe"}
            </Button>
          ) : null}
          {audio ? <IconAction label={playback?.playing ? "Pause" : "Play"} icon={playback?.playing ? "Pause" : "Play"} onClick={() => onPlay(clip)} /> : null}
          {audio ? <IconAction label="Download the audio" icon="Download" onClick={download} /> : null}
          {clip.text === "" ? null : <CopyAction text={clip.text} />}
          {settled && audio && clip.engines.length > 0 ? <IconAction label="Transcribe again" icon="RotateCcw" onClick={() => onTranscribe(clip, "auto")} /> : null}
          {settled ? <IconAction label="Delete" icon="Trash2" onClick={() => onDelete(clip)} /> : null}
          {settled && (audio || clip.engines.length > 1) ? (
            <div className="-mr-2 ml-auto">
              <EnginePicker clip={clip} server={server} onPick={(engine) => onTranscribe(clip, engine)} />
            </div>
          ) : null}
        </div>
      ) : null}
      {playback === null ? null : <PlayerBar playback={playback} seek={onSeek} />}
    </li>
  );
});
