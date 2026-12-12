import type { ExecutorInfo } from "@ramulus/core";
import type { useT } from "../../i18n.tsx";

export function statusChip(t: ReturnType<typeof useT>, e: ExecutorInfo): [string, string] {
  switch (e.readiness.status) {
    case "probing":
      return [t("agents.store.probing"), ""];
    case "ready":
      return [t("set.agents.ready"), "ok"];
    case "partial":
      return [t("agents.store.partial"), "ok"];
    case "needs-login":
      return [t("set.agents.needsLogin"), "att"];
    case "not-installed":
      return [t("set.agents.notInstalled"), ""];
    case "unsupported":
      return [t("set.agents.unsupported"), ""];
    case "error":
      return [t("set.agents.error"), "err"];
  }
}
