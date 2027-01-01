import { type ExecutorInfo, resolveCatalogEffort } from "@ramulus/core";
import { useLayoutEffect, useRef } from "react";
import { formatUserError } from "../errors.ts";
import { useT } from "../i18n.tsx";
import { useShell, useTabHidden } from "../shell/context.ts";
import { useDeviceEnvironment } from "../shell/environment.ts";
import { isMacPlatform, type ShortcutId } from "../state/shortcuts.ts";
import { useShortcutChord } from "../state/ui-store.ts";
import { modelHasKnownEfforts, reasoningOptions, type resolveModel } from "./model/composer.ts";
import { useModelEffortOptions } from "./use-model-effort-options.ts";

export function useEffortShortcut(
  target: string,
  workspaceId: string,
  executor: ExecutorInfo | null | undefined,
  selection: ReturnType<typeof resolveModel>,
  apply: (effort: string) => Promise<unknown>,
) {
  const { overlays } = useShell();
  const translate = useT();
  const hidden = useTabHidden();
  const virtual = useDeviceEnvironment().input.keyboardMode === "virtual";
  const increase = useShortcutChord("increase-effort");
  const decrease = useShortcutChord("decrease-effort");
  const { model, modelId, effort } = selection;
  const dynamic = !!workspaceId && executor?.capabilities.modelEffortOptions;
  const native = useModelEffortOptions(workspaceId, dynamic ? executor.id : undefined, modelId, false);
  const options = reasoningOptions(modelHasKnownEfforts(model) ? model : native.data);
  const enabled = !hidden && !!executor && (options ? options.efforts.length > 1 : !!native.key);
  const pending = useRef<{ steps: number[]; scope: string } | null>(null);
  const latest = useRef({ effort, apply });
  latest.current = { effort, apply };
  const scope = JSON.stringify([target, workspaceId, executor?.id, modelId, native.key, enabled]);
  const position = useRef({ scope, effort });
  useLayoutEffect(() => {
    position.current = { scope, effort };
  }, [scope, effort]);
  useLayoutEffect(() => {
    return () => {
      if (pending.current?.scope === scope) pending.current = null;
    };
  }, [scope]);

  const adjust = async (delta: 1 | -1) => {
    if (pending.current) {
      pending.current.steps.push(delta);
      return;
    }
    const request = { steps: [delta], scope };
    pending.current = request;
    try {
      const tiers = options ?? reasoningOptions(await native.load());
      if (!tiers || pending.current !== request || latest.current.effort !== effort) return;
      const { efforts } = tiers;
      if (efforts.length < 2) return;
      const active = resolveCatalogEffort(tiers, position.current.effort) ?? "";
      let index = Math.max(0, efforts.indexOf(active));
      while (request.steps.length && pending.current === request) {
        // Preserve key order at the bounds, but send only the final level of each burst.
        const next = request.steps.reduce((i, step) => Math.max(0, Math.min(i + step, efforts.length - 1)), index);
        request.steps.length = 0;
        const value = efforts[next];
        if (!value || next === index) return;
        const result = await latest.current.apply(value);
        if (pending.current !== request || (result && typeof result === "object" && "error" in result && result.error))
          return;
        position.current.effort = value;
        index = next;
      }
    } catch (error) {
      if (pending.current === request) overlays.toast(formatUserError(error, translate), { kind: "err" });
    } finally {
      if (pending.current === request) pending.current = null;
    }
  };

  return {
    hint: enabled && !virtual ? [increase, decrease].filter(Boolean).join(" · ") || undefined : undefined,
    handle(event: KeyboardEvent, action: ShortcutId | null) {
      if (action !== "increase-effort" && action !== "decrease-effort") return false;
      if (!enabled || (!isMacPlatform() && event.getModifierState("AltGraph"))) return false;
      event.preventDefault();
      if (!event.repeat) void adjust(action === "increase-effort" ? 1 : -1);
      return true;
    },
  };
}
