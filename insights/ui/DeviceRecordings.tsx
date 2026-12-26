// Recordings the server does not have in full yet: still on this device, and on their way.
import { experimental_saveFile as saveFile } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { voiceClient } from "../../client";
import { Progress } from "../../components/ui/progress";
import type { DeviceItem } from "../../outbox";
import { extensionOf } from "../mime";
import { fmtBytes, fmtTime, recordingName } from "./fmt";
import { IconAction, StatusLine, type Status } from "./RecordingRow";
import { PlayerBar, type Player } from "./player";

function progressOf(item: DeviceItem): Status {
  if (item.state === "recording") return { tone: "busy", text: "Recording…" };
  if (item.state === "uploading") return { tone: "busy", text: `Uploading ${Math.floor((item.sentBytes / item.bytes) * 100)}%` };
  return { tone: "quiet", text: item.trouble === null ? "Waiting for a connection. It uploads by itself." : `${item.trouble} It tries again by itself.` };
}

export function DeviceRecordings({ items, player }: { items: DeviceItem[]; player: Player }) {
  if (items.length === 0) return null;
  const { outbox } = voiceClient();
  const file = async (item: DeviceItem) => {
    const audio = await outbox.audio(item.uid);
    // It arrived on the server in the meantime.
    if (audio === null) throw new Error("gone");
    return { blob: new Blob([audio.data], { type: audio.mime }), name: `${recordingName(item.startedAt)}.${extensionOf(audio.mime)}` };
  };
  const download = (item: DeviceItem) =>
    void file(item).then(
      ({ blob, name }) => saveFile({ blob, fileName: name }),
      () => toast.error("Could not read this recording."),
    );
  return (
    <section aria-label={`Still ${outbox.here}`} className="space-y-2">
      <h2 className="text-xs font-medium text-muted-foreground">Still {outbox.here}</h2>
      <ul className="divide-y divide-border rounded-lg border border-border bg-card">
        {items.map((item) => {
          const playback = player.key === item.uid ? player.playback : null;
          return (
            <li key={item.uid} data-device-uid={item.uid} data-status={item.state} className="space-y-2 px-3 py-3 md:px-4">
              <p className="text-xs tabular-nums text-muted-foreground">
                <time dateTime={new Date(item.startedAt).toISOString()}>{fmtTime(item.startedAt)}</time> · {fmtBytes(item.bytes)}
              </p>
              <StatusLine {...progressOf(item)} />
              {item.state === "recording" ? null : (
                <>
                  {item.sentBytes === 0 && item.state === "waiting" ? null : <Progress value={(item.sentBytes / item.bytes) * 100} className="h-1.5" aria-label="Uploaded" />}
                  <div className="-ml-2 flex items-center gap-0.5">
                    <IconAction label={playback?.playing ? "Pause" : "Play"} icon={playback?.playing ? "Pause" : "Play"} onClick={() => player.toggle(item.uid, async () => URL.createObjectURL((await file(item)).blob))} />
                    <IconAction label="Download the audio" icon="Download" onClick={() => download(item)} />
                  </div>
                </>
              )}
              {playback === null ? null : <PlayerBar playback={playback} seek={player.seek} />}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
