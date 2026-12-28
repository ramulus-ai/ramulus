import {
  acceptsPluginValue,
  decodePluginInput,
  examplePluginValue,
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
import { type PluginTarget, usePluginMutation, usePluginProjection } from "./connection.ts";
import { PluginProblem, PluginRunView } from "./PluginView.tsx";
import { RegisteredAction } from "./RegisteredAction.tsx";
import { StagedTestPicker } from "./StagedTestPicker.tsx";
import { SystemAccess, ToolAccess } from "./SystemAccess.tsx";

const stepLabels = {
  "agent.delegate": "plugins.piReview",
  "model.request": "plugins.modelReview",
  "task.run": "plugins.testReview",
  "git.pr.draft": "plugins.pullDraft",
} as const;
function optionalLabel(cap: PluginCapability) {
  if (!Object.hasOwn(stepLabels, cap)) throw Error("incompatible_contract");
  return stepLabels[cap as keyof typeof stepLabels];
}

interface ActionProps {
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
      if (
        installation.unavailable ||
        installation.unavailableActions?.includes(selected) ||
        installation.digest !== item.digest ||
        installation.generation !== item.generation ||
        installation.installationId !== item.installationId ||
        installation.workspaceId !== target.workspaceId ||
        action.id !== selected ||
        (action.entries[0]?.kind !== "script" &&
          action.entries[0]?.kind !== "host" &&
          action.entries[0]?.kind !== "toolRef") ||
        action.effects.some(
          (e) =>
            e !== "read" &&
            (e !== "external" ||
              (!permissions.includes("connector.call") &&
                !permissions.includes("git.pr.draft") &&
                !permissions.includes("model.request") &&
                !permissions.includes("agent.delegate"))) &&
            (e !== "native" ||
              (!permissions.includes("tool.invoke") &&
                !permissions.includes("task.run") &&
                !permissions.includes("host.full"))) &&
            (e !== "localState" || !action.uses.includes("state.write")) &&
            (e !== "workspaceWrite" || !action.uses.includes("workspace.patch.apply")),
        ) ||
        permissions.some(
          (c) =>
            ![
              "workspace.changes.read",
              "workspace.files.read",
              "workspace.diff.read",
              "workspace.patch.propose",
              "workspace.patch.apply",
              "model.request",
              "agent.delegate",
              "task.run",
              "tool.invoke",
              "connector.call",
              "host.full",
              "git.pr.draft",
              "state.read",
              "state.write",
            ].includes(c),
        ) ||
        action.uses.some((c) => c === "workspace.files.read" || c === "workspace.diff.read") !==
          !!installation.selectionActions?.includes(selected)
      )
        throw Error("incompatible_contract");
      const missingSteps = action.optionalUses.filter((cap) => !availableOptional.includes(cap)).map(optionalLabel);
      // Only show steps the current Host offers for this caller. Starting
      // one still requires its own host-issued review and confirmation.
      return {
        seq: 0,
        systemAccess,
        operation,
        toolAccess,
        action: { ...action, uses: [...action.uses, ...availableOptional] },
        missingSteps,
      };
    },
    [selected, item.digest, item.generation, item.installationId, target.api, target.workspaceId],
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
  const missing = item.unavailableActions?.filter((id) => item.actions.includes(id));
  const [fresh, setFresh] = useState(true);
  const [selected, select] = useState(item.actions.find((id) => !item.unavailableActions?.includes(id)));
  const { data, offline, refresh } = useDescription(target, item, selected);
  const description = data?.action;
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
      {!offline && description?.entries[0]?.kind === "host" ? (
        <SystemAccess
          serviceId={description.entries[0].service ? description.id : undefined}
          item={item}
          target={target}
          access={data?.systemAccess}
          refresh={refresh}
        />
      ) : null}
      {offline || !selected || item.unavailableActions?.includes(selected) ? (
        <PluginProblem reason="unavailable" refresh={refresh} />
      ) : description?.id === selected && description.entries[0]?.kind === "toolRef" ? (
        <RegisteredAction
          key={selected}
          target={target}
          item={item}
          actionId={selected}
          opRef={description.entries[0].opRef}
          review={data?.operation}
          refresh={refresh}
        />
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
    plain ? "" : (JSON.stringify(examplePluginValue(action.input), null, 2) ?? ""),
  );
  const { busy, failure, perform } = usePluginMutation();
  const [reviewing, setReviewing] = useState(false);
  const scoped = item.selectionActions?.includes(action.id);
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
              ...(action.uses.includes("workspace.changes.read") ? [t("plugins.read")] : []),
              ...(action.uses.includes("state.read")
                ? [t(action.uses.includes("state.write") ? "plugins.stateWrite" : "plugins.stateRead")]
                : []),
              ...(!action.uses.length ? [t("plugins.sample")] : []),
            ].join(" · ")}
          </span>
          <button
            type="button"
            className="btn sm"
            disabled={busy || !valid || !target.online}
            onClick={() => void perform(async () => setRun(await invoke(action.id, input)))}
          >
            {run ? <Icon name="reload" cls="xs" /> : null}
            {t(run ? "right.refresh" : "tool.verb.execute")}
          </button>
        </div>
      )}
      {failure ? <PluginProblem reason={failure} /> : null}
      {run ? (
        <PluginRunView
          key={run}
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
  const choose = (path: string, testTarget?: PluginTestTarget) =>
    void perform(async () => {
      setRun(null);
      setExpired(false);
      const file = await target.api.reviewSelection(target.workspaceId, {
        installationId: item.installationId,
        generation: item.generation,
        actionId: action.id,
        path,
        ...(testTarget ? { testTarget } : {}),
        input: decodePluginInput(source),
      });
      if (
        file.path !== path ||
        (file.text !== undefined) !== action.uses.includes("workspace.files.read") ||
        (file.diff !== undefined) !== action.uses.includes("workspace.diff.read")
      )
        throw Error("scope_changed");
      setPreview({ file, source });
    });
  const staged = new Set(data?.paths);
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
        <strong className="plugin-grow">{t(file ? "plugins.selectedRead" : "plugins.selectStaged")}</strong>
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
          {action.uses.includes("workspace.patch.apply") ? (
            <span className="plugin-caption">{t("plugins.editSeparate")}</span>
          ) : null}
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
                      className="btn sm ghost"
                      disabled={busy}
                      onClick={() => choose(path)}
                    >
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
      {busy ? <span role="status">{t("common.loading")}</span> : null}
      {failure || expired ? (
        <span role="status" className="plugin-warning">
          {t("plugins.selectedFailed")}
        </span>
      ) : null}
    </div>
  );
}
