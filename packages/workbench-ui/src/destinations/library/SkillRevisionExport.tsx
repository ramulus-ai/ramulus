import type { LibraryRevisionItem } from "@ramulus/core";
import { useState } from "react";
import { useDeviceAccess } from "../../device-management/access.ts";
import { useHostStore } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import { promptPathDialog } from "./shared.tsx";

export function SkillRevisionExport({ entryId, item }: { entryId: string; item: LibraryRevisionItem }) {
  const host = useHostStore();
  const access = useDeviceAccess();
  const api = useShell();
  const t = useT();
  const [busy, setBusy] = useState(false);
  const write = host.client.librarySkillRevisionExport;
  const files = item.skillFiles;
  if (!write || !files?.available || item.resource.kind !== "skill" || access.remote) return null;
  const start = async () => {
    const parent = await promptPathDialog(api.overlays, {
      title: t("library.revisions.rev", { rev: item.revision }),
      label: t("library.history.exportLabel", { name: `${item.resource.name}-rev-${item.revision}` }),
      okLabel: t("library.history.export"),
      cancelLabel: t("common.cancel"),
      onPickFolder: api.platform.pickFolder,
    });
    if (!parent) return;
    setBusy(true);
    try {
      const saved = await write(entryId, item.revision, parent);
      if (saved.revision !== item.revision || saved.digest !== files.digest || saved.count !== files.count)
        throw Error(t("library.organize.unconfirmed"));
      api.overlays.toast(t("library.skill.exportedToast", { path: saved.path }), { kind: "ok" });
    } catch (err) {
      api.overlays.toast(err instanceof Error ? err.message : String(err), { kind: "err" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <button type="button" className="btn sm" disabled={busy} onClick={() => void start()}>
      {t("library.history.export")}
    </button>
  );
}
