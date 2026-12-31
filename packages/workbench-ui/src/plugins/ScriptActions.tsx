import {
  acceptsPluginValue,
  decodePluginInput,
  examplePluginValue,
  isPluginMeasurement,
  isPluginTextAction,
  type PluginAction,
  type PluginCapability,
  type PluginInstallation,
  type PluginSelectionReview,
  type PluginTestTarget,
  stagedTestPaths,
} from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { BunRepair, localBunRepair } from "./BunRepair.tsx";
import { storeBuild } from "./channel.ts";
import { type PluginTarget, usePluginMutation, usePluginProjection } from "./connection.ts";
import { MeasurementAction } from "./MeasurementAction.tsx";
import { type ActionOutcome, type OpenPanelAction, PluginProblem, PluginRunView } from "./PluginView.tsx";
import { RegisteredAction } from "./RegisteredAction.tsx";
import { StagedTestPicker } from "./StagedTestPicker.tsx";
import { SystemAccess, ToolAccess } from "./SystemAccess.tsx";
import { WorkspaceWatch } from "./WorkspaceWatch.tsx";

const stepLabels = {
  "agent.delegate": "plugins.piReview",
  "model.request": "plugins.modelReview",
  "task.run": "plugins.testReview",
  "git.pr.draft": "plugins.pullDraft",
  "git.push": "plugins.pushBranch",
  "git.stage": "plugins.stageEdit",
} as const;
function optionalLabel(cap: PluginCapability) {
  if (!Object.hasOwn(stepLabels, cap)) throw Error("incompatible_contract");
  return stepLabels[cap as keyof typeof stepLabels];
}

interface ActionProps {
  openPanelAction?: OpenPanelAction | undefined;
  note?: string | undefined;
  target: PluginTarget;
  item: PluginInstallation;
  initial: string | null;
  clear: () => void;
  allowedPaths?: readonly string[] | undefined;
  rememberModel: (id: string | null) => void;
  invoke: (id: string, input: unknown, handle?: string) => Promise<string>;
}

/** A version change requires a fresh description and a new input decision. */
function useDescription(target: PluginTarget, item: PluginInstallation, selected: string | undefined) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!selected) throw Error("incompatible_contract");
      const {
        action,
        installation,
        systemAccess,
        operation,
        toolAccess,
        availableOptional = [],
      } = await target.api.describe(target.workspaceId, item.installationId, selected, signal);
      const permissions = [...action.uses, ...action.optionalUses];
      const measurement = isPluginMeasurement(action.uses[0]);
      if (
        installation.unavailable ||
        installation.unavailableActions?.includes(selected) ||
        installation.digest !== item.digest ||
        installation.generation !== item.generation ||
        installation.installationId !== item.installationId ||
        installation.workspaceId !== target.workspaceId ||
        action.id !== selected ||
        (permissions.some(isPluginMeasurement) &&
          (!measurement ||
            action.entries[0]?.kind !== "toolRef" ||
            action.output.kind !== "number" ||
            permissions.length !== 1 ||
            operation)) ||
        (permissions.includes("git.push") &&
          (action.uses.length !== 1 ||
            action.uses[0] !== "workspace.changes.read" ||
            action.optionalUses.length !== 1 ||
            action.optionalUses[0] !== "git.push" ||
            action.entries[0]?.kind !== "script")) ||
        (action.entries[0]?.kind !== "script" &&
          action.entries[0]?.kind !== "host" &&
          action.entries[0]?.kind !== "toolRef") ||
        action.effects.some(
          (e) =>
            e !== "read" &&
            (e !== "external" ||
              (!permissions.includes("connector.call") &&
                !permissions.includes("network.request") &&
                !permissions.includes("git.pr.draft") &&
                !permissions.includes("git.push") &&
                !permissions.includes("model.request") &&
                !permissions.includes("agent.delegate"))) &&
            (e !== "native" ||
              (!measurement &&
                !permissions.includes("tool.invoke") &&
                !permissions.includes("task.run") &&
                !permissions.includes("host.full"))) &&
            (e !== "localState" || !action.uses.includes("state.write")) &&
            (e !== "workspaceWrite" ||
              (!action.uses.includes("workspace.patch.apply") && !action.uses.includes("workspace.files.write"))),
        ) ||
        permissions.some(
          (c) =>
            ![
              "workspace.changes.read",
              "workspace.directory.read",
              "workspace.files.read",
              "workspace.files.watch",
              "workspace.files.write",
              "workspace.diff.read",
              "workspace.patch.propose",
              "workspace.patch.apply",
              "git.stage",
              "model.request",
              "agent.delegate",
              "task.run",
              "tool.invoke",
              "browser.session",
              "computer.window",
              "connector.call",
              "network.request",
              "host.full",
              "git.pr.draft",
              "git.push",
              "state.read",
              "state.write",
            ].includes(c),
        ) ||
        action.uses.some((c) => c === "workspace.files.read" || c === "workspace.diff.read") !==
          !!installation.selectionActions?.includes(selected)
      )
        throw Error("incompatible_contract");
      const offered = availableOptional.filter((cap) => cap !== "git.push" || !target.remoteName);
      const missingSteps = action.optionalUses.filter((cap) => !offered.includes(cap)).map(optionalLabel);
      // Only show steps the current Host offers for this caller. Starting
      // one still requires its own host-issued review and confirmation.
      return {
        seq: 0,
        systemAccess,
        operation,
        toolAccess,
        action: { ...action, uses: [...action.uses, ...offered] },
        missingSteps,
      };
    },
    [selected, item.digest, item.generation, item.installationId, target.api, target.workspaceId, target.remoteName],
  );
  return usePluginProjection(
    target,
    `action/${item.installationId}/${item.generation}/${selected}`,
    load,
    ({ events }, snapshot) =>
      events.some(
        (e) =>
          (e.type === "plugin.installation.changed" &&
            (e.resourceId === item.installationId || snapshot.action.entries[0]?.kind === "host")) ||
          e.type === "plugin.access.changed" ||
          (snapshot.action.entries[0]?.kind === "host" &&
            snapshot.action.entries[0].service &&
            e.type === "plugin.run.changed" &&
            (!snapshot.systemAccess?.service || snapshot.systemAccess.service.runId === e.resourceId)),
      ),
    true,
  );
}
export function TextToolAccess({
  target,
  item,
  actionId,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  actionId: string;
}) {
  const { data, offline, refresh } = useDescription(target, item, actionId);
  return !offline && data?.toolAccess && data.action.id === actionId ? (
    <ToolAccess item={item} target={target} actionId={actionId} access={data.toolAccess} refresh={refresh} />
  ) : null;
}
export function ScriptActions(props: ActionProps) {
  const { target, item } = props;
  const t = useT();
  const locale = useLocale();
  const [fresh, setFresh] = useState(true);
  const [selected, select] = useState(item.actions.find((id) => !item.unavailableActions?.includes(id)));
  const { data, offline, refresh } = useDescription(target, item, selected);
  const repair = storeBuild ? undefined : localBunRepair(item, target, offline);
  const missing = item.unavailableActions?.filter((id) => item.actions.includes(id) && !repair?.actions.includes(id));
  const description = data?.action;
  const capability = description?.uses[0];
  return (
    <div className="plugin-stack">
      {item.actions.length > 1 ? (
        <div className="plugin-line">
          {item.actions.map((id) => (
            <button
              className={id === selected ? "btn sm primary" : "btn sm"}
              type="button"
              key={id}
              aria-pressed={id === selected}
              disabled={item.unavailableActions?.includes(id)}
              onClick={() => {
                if (id !== selected) {
                  props.clear();
                  setFresh(false);
                  select(id);
                }
              }}
            >
              {id}
            </button>
          ))}
        </div>
      ) : null}
      {repair ? <BunRepair hint={repair} showActions /> : null}
      {missing?.length ? (
        <span role="status" className="plugin-caption">
          {t("plugins.missingActions")} <bdi>{new Intl.ListFormat(locale).format(missing)}</bdi>
        </span>
      ) : null}
      {!offline && description?.id === selected && data?.missingSteps.length ? (
        <span role="status" className="plugin-caption">
          {t("plugins.optionalUnavailable", {
            step: new Intl.ListFormat(locale).format(data.missingSteps.map((key) => t(key))),
          })}
        </span>
      ) : null}
      {!offline && data?.toolAccess && selected && selected === description?.id ? (
        <ToolAccess item={item} target={target} actionId={selected} access={data.toolAccess} refresh={refresh} />
      ) : null}
      {!offline && description?.id === selected && description?.entries[0]?.kind === "host" ? (
        <SystemAccess
          key={`access/${description.id}`}
          actionId={description.id}
          service={!!description.entries[0].service}
          item={item}
          target={target}
          access={data?.systemAccess}
          refresh={refresh}
        />
      ) : null}
      {props.note !== undefined && description && !isPluginTextAction(description) ? (
        <PluginProblem reason="scope_changed" />
      ) : offline || !selected || item.unavailableActions?.includes(selected) ? (
        <PluginProblem reason="unavailable" refresh={refresh} />
      ) : description?.id === selected && description.entries[0]?.kind === "toolRef" ? (
        isPluginMeasurement(capability) ? (
          <MeasurementAction
            key={`${target.id}/${item.installationId}/${item.generation}/${selected}`}
            target={target}
            item={item}
            actionId={selected}
            dimension={description.entries[0].opRef}
            kind={capability === "browser.session" ? "browser" : "window"}
            refresh={refresh}
          />
        ) : (
          <RegisteredAction
            key={selected}
            target={target}
            item={item}
            actionId={selected}
            opRef={description.entries[0].opRef}
            review={data?.operation}
            refresh={refresh}
          />
        )
      ) : description?.entries[0]?.kind === "host" &&
        (!data?.systemAccess?.trusted || description.entries[0].service) ? null : description?.id === selected ? (
        <TypedAction
          key={selected}
          {...props}
          action={description}
          initial={fresh && selected === item.actions[0] ? props.initial : null}
        />
      ) : (
        <span role="status">{t("common.loading")}</span>
      )}
    </div>
  );
}

function TypedAction({
  target,
  note,
  openPanelAction,
  action,
  initial,
  invoke,
  item,
  rememberModel,
  clear,
  allowedPaths,
}: ActionProps & { action: PluginAction }) {
  const t = useT();
  const [run, setActiveRun] = useState(initial);
  const setRun = (id: string | null) => {
    if (target.session.aborted) return;
    if (!id) clear();
    setActiveRun(id);
    if (action.uses.includes("model.request") || action.uses.includes("agent.delegate")) rememberModel(id);
  };
  const plain = action.input.kind === "string";
  const [source, setSource] = useState(() =>
    plain ? (note ?? "") : (JSON.stringify(examplePluginValue(action.input), null, 2) ?? ""),
  );
  const { busy, failure, perform } = usePluginMutation();
  const [reviewing, setReviewing] = useState(false);
  const scoped = item.selectionActions?.includes(action.id);
  const watchable = !scoped && action.uses.includes("workspace.files.watch");
  const [settled, setSettled] = useState<{ id: string; result: ActionOutcome }>();
  const onResult = useCallback((id: string, result: ActionOutcome) => {
    setSettled((current) => (current?.id === id && current.result === result ? current : { id, result }));
  }, []);
  const outcome = settled?.id === run ? settled.result : undefined;
  const simple =
    action.input.kind === "object" && Object.values(action.input.properties).every((field) => field.kind === "boolean");
  const keys = action.input.kind === "object" ? Object.keys(action.input.properties) : [];
  let input: unknown;
  try {
    input = plain ? source : decodePluginInput(source);
  } catch {
    input = undefined;
  }
  const valid = input !== undefined && acceptsPluginValue(action.input, input);
  const execute = () => void perform(async () => setRun(await invoke(action.id, input)));
  return (
    <>
      {simple ? (
        keys.map((key) => (
          <div key={key} className="plugin-line">
            <button
              key={key}
              type="button"
              role="switch"
              className={`switch${(input as Record<string, boolean>)[key] ? " on" : ""}`}
              aria-label={key}
              aria-checked={!!(input as Record<string, boolean>)[key]}
              disabled={busy || reviewing}
              onClick={() => {
                const current = input as Record<string, boolean>;
                setSource(JSON.stringify({ ...current, [key]: !current[key] }));
                setRun(null);
              }}
            />
            <bdi>{key}</bdi>
          </div>
        ))
      ) : (
        <label className="plugin-stack">
          {t("composer.ctx.input")}
          {plain ? null : " · JSON"}
          <textarea
            className="input plugin-editor"
            dir={plain ? "auto" : "ltr"}
            spellCheck={false}
            value={source}
            disabled={busy || reviewing}
            aria-invalid={!valid}
            onChange={(e) => {
              setSource(e.currentTarget.value);
              setRun(null);
            }}
          />
        </label>
      )}
      {!valid ? (
        <span className="plugin-warning" role="status">
          {t("plugins.invalidInput")}
        </span>
      ) : null}
      {scoped ? (
        run ? (
          <button type="button" className="btn sm" onClick={() => setRun(null)}>
            {t("plugins.anotherFile")}
          </button>
        ) : valid ? (
          <FileReview
            setReviewing={setReviewing}
            target={target}
            item={item}
            action={action}
            source={source}
            invoke={invoke}
            setRun={setRun}
            allowedPaths={allowedPaths}
          />
        ) : null
      ) : (
        <div className="plugin-line">
          <span className="plugin-grow plugin-caption">
            {[
              ...(!run && action.uses.includes("git.pr.draft") ? [t("plugins.pullSeparate")] : []),
              ...(!run && action.uses.includes("git.push") ? [t("plugins.pushSeparate")] : []),
              ...(action.uses.includes("workspace.changes.read") ? [t("plugins.read")] : []),
              ...(action.uses.includes("workspace.directory.read") ? [t("plugins.directoryRead")] : []),
              ...(action.uses.includes("state.read")
                ? [t(action.uses.includes("state.write") ? "plugins.stateWrite" : "plugins.stateRead")]
                : []),
              ...(!action.uses.length ? [t("plugins.noExtraPermissions")] : []),
            ].join(" · ")}
          </span>
          <button type="button" className="btn sm" disabled={busy || !valid || !target.online} onClick={execute}>
            {run ? <Icon name="reload" cls="xs" /> : null}
            {plain && target.remoteName
              ? t("plugins.sendInput", { host: target.remoteName })
              : t(outcome === "timeout" ? "common.retry" : run ? "right.refresh" : "tool.verb.execute")}
          </button>
          {run && watchable ? (
            <WorkspaceWatch
              target={target}
              ready={valid && !busy && outcome === "success"}
              failed={!!failure || outcome === "failed" || outcome === "timeout"}
              refresh={execute}
            />
          ) : null}
        </div>
      )}
      {failure ? <PluginProblem reason={failure} /> : null}
      {run ? (
        <PluginRunView
          key={run}
          onResult={onResult}
          openPanelAction={openPanelAction}
          target={target}
          runId={run}
          installed={item}
          delegate={action.uses.includes("agent.delegate")}
        />
      ) : null}
    </>
  );
}

function FileReview({
  allowedPaths,
  setReviewing,
  target,
  item,
  action,
  source,
  invoke,
  setRun,
}: Omit<ActionProps, "initial" | "rememberModel" | "clear"> & {
  action: PluginAction;
  source: string;
  setRun: (run: string | null) => void;
  setReviewing: (active: boolean) => void;
}) {
  const t = useT();
  const { perform, busy, failure } = usePluginMutation();
  useEffect(() => {
    setReviewing(busy);
    return () => setReviewing(false);
  }, [busy, setReviewing]);
  const [preview, setPreview] = useState<{ file: PluginSelectionReview; source: string } | null>(null);
  const [expired, setExpired] = useState(false);
  const [withTest, setWithTest] = useState(false);
  const [selection, setSelection] = useState<string[] | null>(null);
  const optionalTest = action.optionalUses.includes("task.run") && action.uses.includes("task.run");
  const task = action.uses.includes("task.run") && (!optionalTest || withTest);
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [{ files }, support] = await Promise.all([
        target.client.workspaceChanges(target.workspaceId, signal, { fresh: true }),
        task ? target.api.capabilities(signal) : undefined,
      ]);
      return {
        seq: 0,
        modules: support?.features.includes("staged-modules") ?? false,
        paths: files.filter((f) => f.area === "staged" && (f.status === "A" || f.status === "M")).map((f) => f.path),
      };
    },
    [target.client, target.workspaceId, target.api, task],
  );
  const { data, offline, refresh } = usePluginProjection(
    target,
    task ? "staged/testing" : "staged",
    load,
    () => false,
    false,
  );
  useEffect(() => {
    if (preview && preview.source !== source) {
      setPreview(null);
      setExpired(false);
    }
  }, [source, preview]);
  useEffect(() => {
    if (!preview) return;
    const timer = setTimeout(
      () => {
        setPreview(null);
        setExpired(true);
      },
      Math.max(0, Math.min(60000, preview.file.expiresAt - Date.now())),
    );
    return () => clearTimeout(timer);
  }, [preview]);
  const file = preview?.source === source ? preview.file : null;
  const [filter, setFilter] = useState("");
  if (!target.operator) return <PluginProblem reason="permission_denied" />;
  if (offline) return <PluginProblem reason="offline" refresh={refresh} />;
  const choose = (path: string, testTarget?: PluginTestTarget, paths?: string[]) =>
    void perform(async () => {
      setRun(null);
      setExpired(false);
      const file = await target.api.reviewSelection(target.workspaceId, {
        installationId: item.installationId,
        generation: item.generation,
        actionId: action.id,
        path,
        ...(paths ? { paths } : {}),
        ...(testTarget ? { testTarget } : {}),
        input: decodePluginInput(source),
      });
      if (
        file.path !== path ||
        file.files.some(
          (member) =>
            (member.text !== undefined) !== action.uses.includes("workspace.files.read") ||
            (member.diff !== undefined) !== action.uses.includes("workspace.diff.read"),
        )
      )
        throw Error("scope_changed");
      setPreview({ file, source });
    });
  const staged = new Set(data?.paths);
  const selectable = data?.paths.filter((path) => !allowedPaths || allowedPaths.includes(path)) ?? [];
  const multi =
    !task &&
    !optionalTest &&
    selectable.length > 1 &&
    !action.uses.includes("model.request") &&
    !action.uses.includes("agent.delegate");
  const picked = multi && selection ? selection.filter((path) => selectable.includes(path)) : null;
  const modules = task && data?.modules;
  const paths = data?.paths.filter(
    (path) =>
      (!allowedPaths || allowedPaths.includes(path)) &&
      path.toLowerCase().includes(filter.toLowerCase()) &&
      (!task ||
        (modules
          ? stagedTestPaths(path).some((file) => staged.has(file))
          : path.endsWith(".ts") && !/\.(test|spec|d)\.ts$/.test(path) && staged.has(`${path.slice(0, -3)}.test.ts`))),
  );
  return (
    <div className="plugin-stack plugin-review">
      <div className="plugin-line">
        <strong className="plugin-grow">
          {t(file ? "plugins.selectedRead" : picked ? "plugins.selectFiles" : "plugins.selectStaged")}
        </strong>
        {!file && multi ? (
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            aria-pressed={!!picked}
            onClick={() => setSelection(picked ? null : [])}
          >
            {t(picked ? "common.cancel" : "plugins.selectFiles")}
          </button>
        ) : null}
        <button
          type="button"
          className="btn xs"
          disabled={busy}
          onClick={() => {
            setPreview(null);
            setRun(null);
            refresh();
          }}
        >
          {t(file ? "wizard.back" : "right.refresh")}
        </button>
      </div>
      {action.uses.includes("workspace.directory.read") ? (
        <span className="plugin-caption">{t("plugins.directoryRead")}</span>
      ) : null}
      {action.uses.includes("agent.delegate") ? (
        <span className="plugin-caption">{t("plugins.piSeparate")}</span>
      ) : action.uses.includes("model.request") ? (
        <span className="plugin-caption">{t("plugins.modelSeparate")}</span>
      ) : null}
      {optionalTest && !file ? (
        <div className="plugin-line">
          <button
            type="button"
            className={withTest ? "btn sm primary" : "btn sm"}
            disabled={busy}
            aria-pressed={withTest}
            onClick={() => {
              setExpired(false);
              setFilter("");
              setWithTest(!withTest);
            }}
          >
            {t("plugins.testReview")}
          </button>
        </div>
      ) : null}
      {task ? (
        <span className="plugin-caption">
          {t(file ? "plugins.testSeparate" : modules ? "plugins.testModulesHint" : "plugins.testHint")}
        </span>
      ) : null}
      {file ? (
        <div className="plugin-stack">
          {action.uses.includes("workspace.files.write") || action.uses.includes("workspace.patch.apply") ? (
            <span className="plugin-caption">
              {t(
                action.uses.includes("workspace.files.write")
                  ? "plugins.batchWrite"
                  : action.uses.includes("git.stage")
                    ? "plugins.stageSeparate"
                    : "plugins.editSeparate",
              )}
            </span>
          ) : null}
          {file.files.map((file) => (
            <div className="plugin-stack" key={file.path}>
              <bdi>{file.path}</bdi>
              {file.text !== undefined ? (
                <>
                  <span>{t("plugins.selectedText")}</span>
                  <pre className="plugin-source" dir="ltr">
                    {file.text}
                  </pre>
                </>
              ) : null}
              {file.diff !== undefined ? (
                <>
                  <span>{t("plugins.selectedDiff")}</span>
                  <pre className="plugin-source" dir="ltr">
                    {file.diff}
                  </pre>
                </>
              ) : null}
            </div>
          ))}
          <button
            type="button"
            className="btn sm primary"
            disabled={busy || !target.online}
            onClick={() => {
              setReviewing(true);
              void perform(async () => {
                try {
                  const id = await invoke(action.id, decodePluginInput(source), file.handle);
                  setRun(id);
                } finally {
                  setPreview(null);
                  setReviewing(false);
                }
              });
            }}
          >
            {t("plugins.selectedConfirm")}
          </button>
        </div>
      ) : (
        <>
          {data && data.paths.length > 8 ? (
            <input
              className="input"
              type="search"
              value={filter}
              aria-label={t("plugins.selectStaged")}
              onChange={(e) => setFilter(e.currentTarget.value)}
            />
          ) : null}
          {data ? (
            paths?.length ? (
              <div className="plugin-stack plugin-staged">
                {paths.map((path) =>
                  modules ? (
                    <StagedTestPicker key={path} path={path} staged={staged} busy={busy} choose={choose} />
                  ) : (
                    <button
                      key={path}
                      type="button"
                      className={picked?.includes(path) ? "btn sm primary" : "btn sm ghost"}
                      aria-pressed={picked?.includes(path)}
                      disabled={busy || (!!picked && picked.length >= 32 && !picked.includes(path))}
                      onClick={() => {
                        if (!picked) return choose(path);
                        setSelection(
                          picked.includes(path) ? picked.filter((value) => value !== path) : [...picked, path],
                        );
                      }}
                    >
                      {picked?.includes(path) ? <Icon name="check" cls="xs" /> : null}
                      <bdi>{path}</bdi>
                    </button>
                  ),
                )}
              </div>
            ) : (
              <span role="status" className="plugin-caption">
                {t(data.paths.length ? "right.noMatch" : "changes.noneStaged")}
              </span>
            )
          ) : (
            <span role="status">{t("common.loading")}</span>
          )}
        </>
      )}
      {!file && picked ? (
        <div className="plugin-line">
          <span className="plugin-grow">{t("wt.disc.selectedCount", { n: picked.length })}</span>
          <button
            type="button"
            className="btn sm primary"
            disabled={busy || !picked.length}
            onClick={() => {
              if (picked[0]) choose(picked[0], undefined, picked);
            }}
          >
            {t("plugins.changeReview")}
          </button>
        </div>
      ) : null}
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure || expired ? (
        <span role="status" className="plugin-warning">
          {t("plugins.selectedFailed")}
        </span>
      ) : null}
    </div>
  );
}
