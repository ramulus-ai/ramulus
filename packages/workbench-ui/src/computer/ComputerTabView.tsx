// Workbench split-pane computer:<sessionId> wrapper around the shared <ComputerStageView> engine.
import { useComputerDestStore } from "../destinations/computer/store.ts";
import { useShell } from "../shell/context.ts";
import { ComputerStageView, getLatestComputerTelemetry, subscribeComputerTelemetry } from "./ComputerStageView.tsx";

export { getLatestComputerTelemetry, subscribeComputerTelemetry };

export function ComputerTabView({
  sessionId,
  hidden = false,
  paneId,
}: {
  sessionId: string;
  hidden?: boolean;
  paneId?: string;
}) {
  const api = useShell();
  const openInComputerDest = (sid: string) => {
    useComputerDestStore.getState().openSession(sid);
    api.go("computer");
    api.ui.getState().set(() => ({ mobileView: "detail" }));
  };

  return (
    <ComputerStageView
      sessionId={sessionId}
      surface="workbench"
      hidden={hidden}
      {...(paneId ? { paneId } : {})}
      onOpenInDestination={openInComputerDest}
    />
  );
}
