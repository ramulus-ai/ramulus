import { useHostLabels } from "../host/display-names.ts";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { isRemoteOnlyPlatform } from "../platform.ts";
import { useShell } from "../shell/context.ts";
import { EmptyState } from "../ui/EmptyState.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { usePluginHost } from "../workbench/model/plugin-workspace.ts";
import { PluginHub } from "../workbench/PluginHub.tsx";

export function PluginsHome() {
  const api = useShell();
  const overlays = useOverlays();
  const t = useT();
  const labels = useHostLabels();
  const { address, source, available, workspace, candidates, sourceCount } = usePluginHost();
  // An unpaired client has no catalog to refresh. A paused Host keeps its pairing.
  const unpaired = sourceCount === 0 && isRemoteOnlyPlatform(api.platform);
  const paused = !source && sourceCount !== undefined && sourceCount > 0;
  if (unpaired || paused) {
    const pair = unpaired && !!api.platform.remoteHosts;
    return (
      <div className="stage-empty">
        <EmptyState
          scene="offline"
          title={t(unpaired ? "conn.guide.noHostTitle" : "conn.guide.pausedTitle")}
          body={unpaired ? t("conn.guide.noHostBody") : undefined}
          actions={
            <button
              type="button"
              className="btn primary"
              onClick={() => {
                if (pair) {
                  void import("../settings/host/HostConnections.tsx").then((m) => m.openPairRemoteHostDialog(api));
                } else api.openSettings("host");
              }}
            >
              <Icon name={pair ? "plus" : "server"} cls="sm" />
              {t(pair ? "conn.connectHost" : "set.host")}
            </button>
          }
        />
      </div>
    );
  }
  // A paired device can read only the projected catalog in a granted workspace.
  const device = source?.connection === "live" && source.capabilities;
  const blocked =
    device && !device.includes("read")
      ? "plugins.accessDenied"
      : device && !workspace
        ? "draft.target.noWorkspaces"
        : undefined;
  const hostPicker =
    available.length > 1 && source ? (
      <button
        type="button"
        className="plugin-hub-scope"
        aria-label={t("host.select")}
        aria-haspopup="menu"
        onClick={(e) =>
          overlays.menu(
            e.currentTarget,
            available.map((host) => ({
              label: labels.name(host),
              checked: host.key === source.key,
              run: () => api.ui.getState().set((s) => ({ filter: { ...s.filter, "plugins:host": host.key } })),
            })),
          )
        }
      >
        <Icon name="server" cls="sm" />
        <bdi>{labels.name(source)}</bdi>
        <Icon name="down" cls="xs" />
      </button>
    ) : null;
  return (
    <PluginHub
      key={source?.key ?? "local"}
      workspaceId={address}
      diagnosticWorkspaces={candidates}
      hostPicker={hostPicker}
      blocked={blocked}
    />
  );
}
