import { definePluginApp } from "@get-bb/plugin-sdk/app";
import "./app.css";
import { collectLeftovers, voiceClient } from "./client";
import { installComposerBridge } from "./composer-bridge";
import { RecordingBanner } from "./insights/ui/RecordingBanner";
import { VoiceMenu, VoicePage } from "./insights/ui/VoicePage";
import { installNativeRecorder } from "./native-recorder";
import { createStreamingRecorder, describeDockFailure, isVoiceSupported, retryRecording } from "./voice-capture";
import { mountVoiceDock } from "./voice-dock";

export default definePluginApp((app) => {
  app.slots.navPanel({ id: "voice", title: "Voice", icon: "Mic", path: "voice", component: VoicePage, headerContent: VoiceMenu });
  app.composer.customize({ id: "voice", scopes: ["thread", "new-thread"], banners: [{ id: "recordings", chrome: "bare", component: RecordingBanner }] });
  app.contentScripts.register({
    id: "voice-dock",
    mount: ({ signal }) => {
      const client = voiceClient();
      const { rpc, outbox } = client;
      // First of all: send what an earlier page could not.
      outbox.start(signal);
      collectLeftovers(client, signal);
      // No mic without HTTPS + MediaRecorder; bb's own composer hides its mic the same way.
      if (!isVoiceSupported()) return;
      const bridge = installComposerBridge({ win: window, rpc, outbox });
      const Recorder = bridge.NativeMediaRecorder;
      const restorePhone = installNativeRecorder({ win: window, outbox, Recorder });
      const unmount = mountVoiceDock({
        signal,
        createRecorder: () => createStreamingRecorder({ rpc, outbox, Recorder }),
        retry: (clipId) => retryRecording(rpc, clipId),
        describeFailure: describeDockFailure,
      });
      return () => {
        unmount();
        restorePhone();
        bridge.uninstall();
      };
    },
  });
});
