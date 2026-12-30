import type { SkillPackage } from "@ramulus/core";
import { useHostStore } from "../../host.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";

const empty: SkillPackage[] = [];

/** Counts and search share only the built-ins. Managed Skills come from the live Library tree. */
export function useBuiltinSkills({ visible = true, live = true }: { visible?: boolean; live?: boolean }) {
  const host = useHostStore();
  const list = host.client.listSkills;
  const { data } = useHostResource<SkillPackage[]>(
    host,
    visible && list ? "library:builtinSkills" : null,
    async (signal) => (list ? (await list(signal)).filter((skill) => skill.source === "builtin") : empty),
    { staleTimeMs: 60_000, enabled: live },
  );
  return data ?? empty;
}
