import {
  DEFAULT_PET_EXECUTOR_SPEC,
  defaultPetExecutor,
  type ExecutorInfo,
  type HostPetDefaults,
  type PetExecutorSpec,
  type PetInstanceConfig,
  petExecutorSettings,
} from "@ramulus/core";
import { useRef } from "react";
import { useT } from "../i18n.tsx";
import { findExecutorByRawKey } from "../state/composer-memory.ts";
import { rawExecutorKey } from "../state/permissions.ts";
import { ExecChip } from "../workbench/AgentPicker.tsx";
import { ModelChip } from "../workbench/ModelPicker.tsx";
import { defaultModel, resolveModel } from "../workbench/model/composer.ts";

export function PetExecutorSettings({
  defaults,
  config,
  executors,
  workspaceId,
  disabled,
  onSave,
}: {
  defaults: HostPetDefaults | null;
  config: PetInstanceConfig | null;
  executors: readonly ExecutorInfo[];
  workspaceId: string;
  disabled: boolean;
  onSave: (role: "main" | "worker", spec: PetExecutorSpec) => Promise<void>;
}) {
  const t = useT();
  // A model pick can be followed by several effort changes in the same open popover.
  const pending = useRef(Promise.resolve());
  return (["main", "worker"] as const).map((role) => {
    const main = role === "main";
    const spec = main ? config?.mainExec : config?.workerExec;
    const overridden = spec?.mode === "override";
    const inheritLabel = t(
      !main && config?.mainExec.mode === "override" ? "pet.cfg.inheritMain" : "set.pet.inheritHost",
    );
    const effective = petExecutorSettings(defaults, config, role);
    const exec = effective.executor
      ? findExecutorByRawKey(executors, effective.executor)
      : defaultPetExecutor(executors);
    const model = resolveModel(exec, effective.model, effective.effort);
    const title = t(main ? "pet.cfg.mainExec" : "pet.cfg.matterExec");
    const save = (next: PetExecutorSpec) => {
      pending.current = pending.current.then(() => onSave(role, next));
    };
    const hasHostSelection = main
      ? defaults?.mainExecutor || defaults?.mainModel || defaults?.mainEffort
      : defaults?.workerExecutor || defaults?.workerModel || defaults?.workerEffort;
    return (
      <fieldset key={role} className="pet-cfg-row is-wrap pet-exec-row" disabled={disabled} aria-label={title}>
        <div className="pet-cfg-copy">
          <b>
            {title}
            {config ? (
              <span className={`pet-inherit-badge${overridden ? " is-overridden" : ""}`}>
                {overridden ? t("set.pet.scopePerPet") : inheritLabel}
              </span>
            ) : null}
          </b>
          <span>{t(main ? "pet.cfg.mainExecSub" : "pet.cfg.matterExecSub")}</span>
        </div>
        <div className="pet-cfg-ctl">
          <ExecChip
            className="btn sm"
            side="bottom"
            align="start"
            executors={executors}
            exec={exec}
            execId={exec?.id ?? effective.executor}
            disabled={!executors.length}
            allowReselect={
              config ? !spec?.executor || !overridden : !(main ? defaults?.mainExecutor : defaults?.workerExecutor)
            }
            onPick={(picked) =>
              save({
                mode: "override",
                executor: rawExecutorKey(picked.id),
                ...(picked.id === exec?.id
                  ? { model: effective.model, effort: effective.effort, fast: effective.fast }
                  : { ...defaultModel(picked), fast: false }),
              })
            }
          />
          {exec && (exec.readiness.models.length > 0 || effective.model) ? (
            <ModelChip
              className="btn sm"
              side="bottom"
              align="start"
              initialView="browse"
              workspaceId={workspaceId}
              exec={exec}
              modelId={model.modelId}
              effort={model.effort}
              {...(config ? { fast: effective.fast } : {})}
              onPick={(choice) =>
                save({
                  mode: "override",
                  executor: rawExecutorKey(exec.id),
                  model: choice.model === undefined ? model.modelId : choice.model,
                  effort: choice.effort === undefined ? model.effort : choice.effort,
                  fast: choice.fast ?? effective.fast,
                })
              }
            />
          ) : null}
          {(config ? overridden : hasHostSelection) ? (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => save({ ...DEFAULT_PET_EXECUTOR_SPEC, fast: false })}
            >
              {config ? inheritLabel : t("model.resetShort")}
            </button>
          ) : null}
        </div>
      </fieldset>
    );
  });
}
