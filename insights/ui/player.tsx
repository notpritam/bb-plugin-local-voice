// One player for the page: starting a recording stops the one before it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Slider } from "../../components/ui/slider";
import { fmtClock } from "./fmt";

export interface Playback {
  playing: boolean;
  /** Seconds. */
  at: number;
  /** Null while the player does not know it (a file straight from the recorder never says). */
  length: number | null;
}
export interface Player {
  /** What is in the player. */
  key: string | null;
  playback: Playback;
  /** Play or pause. `source` is asked for the first time only. */
  toggle: (key: string, source: () => string | Promise<string>) => void;
  seek: (seconds: number) => void;
}

const IDLE: Playback = { playing: false, at: 0, length: null };

export function usePlayer(): Player {
  const audio = useRef<HTMLAudioElement | null>(null);
  const loaded = useRef<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [playback, setPlayback] = useState(IDLE);

  const start = useCallback((element: HTMLAudioElement) => {
    element.play().catch((error: unknown) => {
      // Another recording was started, or the browser wants one more tap.
      if (error instanceof Error && (error.name === "AbortError" || error.name === "NotAllowedError")) return;
      toast.error("Could not play this recording.");
    });
  }, []);

  const toggle = useCallback(
    (next: string, source: () => string | Promise<string>) => {
      const current = audio.current;
      if (current !== null && loaded.current === next) {
        if (current.paused) start(current);
        else current.pause();
        return;
      }
      current?.pause();
      const element = new Audio();
      element.preload = "auto";
      const look = () => {
        if (audio.current !== element) return;
        setPlayback({ playing: !element.paused && !element.ended, at: element.currentTime, length: Number.isFinite(element.duration) ? element.duration : null });
      };
      for (const event of ["play", "pause", "ended", "timeupdate", "seeked", "durationchange"]) element.addEventListener(event, look);
      audio.current = element;
      loaded.current = next;
      setKey(next);
      setPlayback(IDLE);
      const play = (url: string) => {
        if (audio.current !== element) return;
        element.src = url;
        start(element);
      };
      // An iPhone only plays what starts inside the tap.
      const url = source();
      if (typeof url === "string") play(url);
      else url.then(play, () => toast.error("Could not play this recording."));
    },
    [start],
  );
  const seek = useCallback((seconds: number) => {
    if (audio.current !== null) audio.current.currentTime = seconds;
  }, []);
  useEffect(
    () => () => {
      audio.current?.pause();
      audio.current = null;
    },
    [],
  );
  return useMemo(() => ({ key, playback, toggle, seek }), [key, playback, toggle, seek]);
}

export function PlayerBar({ playback, seek }: { playback: Playback; seek: (seconds: number) => void }) {
  const { at, length } = playback;
  return (
    <div className="flex h-8 items-center gap-3 text-xs tabular-nums text-muted-foreground">
      <span>{fmtClock(at * 1000)}</span>
      {length === null ? null : (
        <>
          <Slider aria-label="Position" value={[Math.min(at, length)]} max={length} step={0.1} onValueChange={([to]) => seek(to!)} className="flex-1 py-2" />
          <span>{fmtClock(length * 1000)}</span>
        </>
      )}
    </div>
  );
}
