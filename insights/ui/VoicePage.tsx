import { useState } from "react";
import type { PluginNavPanelProps } from "@get-bb/plugin-sdk/app";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Button } from "../../components/ui/button";
import { COARSE_POINTER_HEADER_ICON_BUTTON_CLASS } from "../../components/ui/coarse-pointer-sizing";
import { ConfirmDeleteDialog, ConfirmDeleteDialogContent } from "../../components/ui/confirm-delete-dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../components/ui/dropdown-menu";
import { Icon } from "../../components/ui/icon";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs";
import { TooltipProvider } from "../../components/ui/tooltip";
import type { insightsRpcContract } from "../rpc";
import { LeaderboardTab } from "./LeaderboardTab";
import { RecordingsTab } from "./RecordingsTab";
import { UsageTab } from "./UsageTab";
import { VoiceTab } from "./VoiceTab";

const TABS = [
  { id: "recordings", label: "Recordings", Content: RecordingsTab },
  { id: "usage", label: "Usage", Content: UsageTab },
  { id: "voice", label: "Your voice", Content: VoiceTab },
  { id: "leaderboard", label: "Leaderboard", Content: LeaderboardTab },
] as const;

export function VoicePage(_props: PluginNavPanelProps) {
  return (
    <TooltipProvider delayDuration={300}>
      <div className="bbv-page">
        <Tabs defaultValue="recordings" className="mx-auto w-full max-w-3xl space-y-4 p-4 md:p-5">
          {/* A phone fits all four only side by side at full width, one size smaller. */}
          <TabsList className="max-md:flex">
            {TABS.map((tab) => (
              <TabsTrigger key={tab.id} value={tab.id} className="max-md:flex-auto max-md:px-1 max-md:text-xs">
                {tab.label}
              </TabsTrigger>
            ))}
          </TabsList>
          {TABS.map(({ id, Content }) => (
            <TabsContent key={id} value={id}>
              <Content />
            </TabsContent>
          ))}
        </Tabs>
      </div>
    </TooltipProvider>
  );
}

/** In bb's title bar. */
export function VoiceMenu() {
  const rpc = useRpc<typeof insightsRpcContract>();
  const [asking, setAsking] = useState(false);
  const clear = () => {
    setAsking(false);
    rpc.call("insights_clear", null).then(
      () => toast.success("Recordings deleted."),
      (error: unknown) => toast.error(`Could not delete them: ${error instanceof Error ? error.message : String(error)}`),
    );
  };
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon" aria-label="More" className={COARSE_POINTER_HEADER_ICON_BUTTON_CLASS}>
            <Icon name="MoreHorizontal" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" mobileTitle="Voice">
          <DropdownMenuItem variant="destructive" onSelect={() => setAsking(true)}>
            <Icon name="Trash2" />
            Delete all recordings
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDeleteDialog open={asking} onOpenChange={setAsking}>
        <ConfirmDeleteDialogContent
          title="Delete all recordings?"
          description="Every recording with its audio and text, and your voice profile. Recordings that are still uploading stay."
          confirmLabel="Delete all"
          pending={false}
          onConfirm={clear}
          onCancel={() => setAsking(false)}
        />
      </ConfirmDeleteDialog>
    </>
  );
}
