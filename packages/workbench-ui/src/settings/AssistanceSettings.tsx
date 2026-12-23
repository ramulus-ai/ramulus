import type { VaultClient } from "@ramulus/client";
import {
  ConversationAssistanceSettings,
  type ConversationModel,
  type HostCredential,
  suggestionInstructions,
  supportsConversationModel,
  TITLE_INSTRUCTIONS,
} from "@ramulus/core";
import { useEffect, useId, useRef, useState } from "react";
import { useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type HostResourceState, useHostResource } from "../model/use-host-resource.ts";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { ReloadButton, useReloadFeedback } from "../ui/ReloadButton.tsx";
import { HostPicker, Row, Seg } from "./controls.tsx";

function useModelCatalog(hostKey: string, vault: VaultClient | undefined, account: HostCredential | undefined) {
  const api = useShell();
  return useHostResource(
    api.host,
    account && vault?.models
      ? JSON.stringify(["vault-models", hostKey, account.id, account.configRevision, account.lastVerifiedAt])
      : null,
    async (signal) => {
      if (!account || !vault?.models) throw new Error("Missing gateway");
      return vault.models(account.id, signal);
    },
    { staleTimeMs: 60_000, gcTimeMs: 300_000 },
  );
}

function ModelField({
  accounts,
  catalog,
  suggestionCount,
  target,
  onChange,
}: {
  accounts: HostCredential[];
  catalog: HostResourceState<string[]>;
  suggestionCount?: number;
  target: ConversationModel | null;
  onChange: (next: ConversationModel | null) => void;
}) {
  const t = useT();
  const account = accounts.find((a) => a.id === target?.credentialId);
  const reload = useReloadFeedback(account?.id);
  const title = suggestionCount === undefined;
  const validCount = title || (Number.isInteger(suggestionCount) && suggestionCount >= 1 && suggestionCount <= 7);
  const label = t(title ? "assist.titleModel" : "assist.suggestionModel");
  const models = catalog.data ?? [];
  const missingModel = target?.model && !models.includes(target.model);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const matches = needle ? models.filter((model) => model.toLowerCase().includes(needle)) : models;
  function selectModel(model: string) {
    if (!target) return;
    setQuery("");
    onChange({ ...target, model });
  }
  return (
    <fieldset className="assist-routing">
      <legend>
        <Icon name={title ? "type" : "spark"} cls="sm" />
        {label}
      </legend>
      <div className="assist-picker">
        <select
          className="input"
          aria-label={`${label} · ${t("assist.gateway")}`}
          value={target?.credentialId ?? ""}
          onChange={(e) => {
            setQuery("");
            onChange(e.target.value ? { credentialId: e.target.value, model: "" } : null);
          }}
        >
          <option value="">{t(title ? "assist.native" : "assist.disabled")}</option>
          {target && !account && (
            <option value={target.credentialId} disabled>
              {t("assist.missing")}
            </option>
          )}
          {accounts.map((a) => (
            <option key={a.id} value={a.id}>
              {a.label} · {a.provider}
            </option>
          ))}
        </select>
        {target && account && (
          <>
            {(models.length > 1 || query) && (
              <div className="input-wrap">
                <Icon name="search" cls="sm" />
                <input
                  ref={searchRef}
                  type="search"
                  aria-label={`${label} · ${t("model.search")}`}
                  placeholder={t("model.search")}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "ArrowDown" && needle && matches.length) {
                      e.preventDefault();
                      resultsRef.current?.querySelector("button")?.focus();
                    }
                    if (e.key === "Enter" && matches.length === 1 && matches[0]) {
                      e.preventDefault();
                      selectModel(matches[0]);
                    }
                    if (e.key === "Escape" && query) {
                      e.stopPropagation();
                      setQuery("");
                    }
                  }}
                />
                <span className="num" role="status">
                  {t("model.count", { count: matches.length })}
                </span>
              </div>
            )}
            <div className="assist-model">
              <select
                className="input"
                aria-label={label}
                required
                value={target.model}
                disabled={models.length === 0}
                onChange={(e) => selectModel(e.target.value)}
              >
                <option value="" disabled>
                  {t(
                    catalog.loading
                      ? "common.loading"
                      : catalog.error
                        ? "assist.catalogError"
                        : models.length
                          ? "model.selectTitle"
                          : "model.empty",
                  )}
                </option>
                {missingModel && (
                  <option value={target.model} disabled>
                    {target.model}
                  </option>
                )}
                {models.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
              <ReloadButton
                label={t("model.refresh")}
                busyLabel={t("right.refreshing")}
                doneLabel={t("right.refreshed")}
                phase={reload.phase}
                busy={catalog.refreshing}
                onClick={() => void reload.run(() => catalog.refresh(true))}
                disabled={catalog.loading || catalog.refreshing}
              />
            </div>
          </>
        )}
      </div>
      {target && account && (
        <>
          {needle && models.length > 0 && (
            <div className="assist-results" ref={resultsRef}>
              {!matches.length && <span role="status">{t("model.noMatch")}</span>}
              {matches.map((model) => (
                <button
                  className="mi opt"
                  type="button"
                  key={model}
                  aria-pressed={model === target.model}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      e.currentTarget.click();
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setQuery("");
                      searchRef.current?.focus();
                      return;
                    }
                    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                    e.preventDefault();
                    const row = e.currentTarget;
                    const next = e.key === "ArrowDown" ? row.nextElementSibling : row.previousElementSibling;
                    if (next instanceof HTMLButtonElement) next.focus();
                    else if (e.key === "ArrowUp") searchRef.current?.focus();
                  }}
                  onClick={(e) => {
                    selectModel(model);
                    if (!e.detail) searchRef.current?.focus();
                  }}
                >
                  <span className="ot">{model}</span>
                  {model === target.model && <Icon name="check" cls="sm" />}
                </button>
              ))}
            </div>
          )}
          {catalog.error ? (
            <span role="alert">{t("assist.catalogError")}</span>
          ) : missingModel && !catalog.loading ? (
            <span role="status">{t("error.model_unavailable")}</span>
          ) : null}
          <Disclosure summary={t("assist.prompt")}>
            {validCount ? (
              <>
                <p>{title ? t("assist.titleGuide") : t("assist.suggestionGuide", { count: suggestionCount })}</p>
                <Disclosure summary={t("msg.viewRaw")}>
                  <p lang="en">{title ? TITLE_INSTRUCTIONS : suggestionInstructions(suggestionCount)}</p>
                </Disclosure>
              </>
            ) : (
              <p role="alert">{t("assist.invalid")}</p>
            )}
          </Disclosure>
        </>
      )}
    </fieldset>
  );
}

function AssistanceForm({ hostKey }: { hostKey: string }) {
  const api = useShell();
  const promptId = useId();
  const t = useT();
  const directory = api.host.directory;
  const client = directory?.clientForHost ? directory.clientForHost(hostKey) : api.host.client;
  const vault = client?.vault;
  const [data, setData] = useState<ConversationAssistanceSettings | null>(null);
  const accounts = useHostTree((s) => (directory?.hostState?.(hostKey) ?? s).vaultCredentials) ?? [];
  const modelAccounts = accounts.filter(supportsConversationModel);
  const accountFor = (target?: ConversationModel | null) => modelAccounts.find((a) => a.id === target?.credentialId);
  const titles = useModelCatalog(hostKey, vault, accountFor(data?.titleModel));
  const suggestions = useModelCatalog(hostKey, vault, accountFor(data?.suggestionModel));
  const [state, setState] = useState<"loading" | "unavailable" | "editing" | "busy" | "invalid" | "failed" | "saved">(
    "loading",
  );
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!vault?.getAssistance || !vault.models) {
      setState("unavailable");
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    if (attempt > 0) setState("loading");
    vault
      .getAssistance(signal)
      .then((prefs) => {
        if (signal.aborted) return;
        setData(prefs);
        setState("editing");
      })
      .catch(() => {
        if (!signal.aborted) setState("unavailable");
      });
    return () => controller.abort();
  }, [vault, attempt]);
  if (state === "loading") return <p role="status">{t("common.loading")}</p>;
  if (!data || !vault || state === "unavailable")
    return (
      <div role="status">
        {t("assist.unavailable")}{" "}
        <button type="button" className="btn" onClick={() => retry(attempt + 1)}>
          {t("common.retry")}
        </button>
      </div>
    );
  const change = (patch: Partial<ConversationAssistanceSettings>) => {
    setData({ ...data, ...patch });
    setState("editing");
  };
  async function save() {
    const parsed = ConversationAssistanceSettings.safeParse(data);
    if (
      !parsed.success ||
      !vault?.saveAssistance ||
      (parsed.data.titleModel && !titles.data?.includes(parsed.data.titleModel.model)) ||
      (parsed.data.suggestionModel && !suggestions.data?.includes(parsed.data.suggestionModel.model))
    ) {
      setState("invalid");
      return;
    }
    setState("busy");
    try {
      setData(await vault.saveAssistance(parsed.data));
      setState("saved");
    } catch {
      setState("failed");
    }
  }
  return (
    <fieldset className="assist-fields" disabled={state === "busy"}>
      <Row title={t("assist.context")} sub={t("assist.privacy")}>
        <NumberStepper
          label={t("assist.context")}
          value={data.contextCount}
          min={1}
          max={50}
          onChange={(contextCount) => change({ contextCount })}
        />
      </Row>
      {!modelAccounts.length && <p>{t("assist.empty")}</p>}
      <Row title={t("assist.title")}>
        <button
          className="switch"
          type="button"
          role="switch"
          aria-label={t("assist.title")}
          aria-checked={data.automaticTitle}
          onClick={() => change({ automaticTitle: !data.automaticTitle })}
        />
      </Row>
      <ModelField
        accounts={modelAccounts}
        catalog={titles}
        target={data.titleModel}
        onChange={(titleModel) => change({ titleModel })}
      />
      {data.titleModel && (
        <div className="assist-prompt">
          <div className="assist-prompt-head">
            <label htmlFor={promptId}>{t("assist.custom")}</label>
            <Seg
              label={t("assist.custom")}
              value={data.replacePrompt ? "replace" : "append"}
              options={[
                ["append", t("assist.append")],
                ["replace", t("assist.replace")],
              ]}
              onChange={(v) => change({ replacePrompt: v === "replace" })}
            />
          </div>
          <textarea
            id={promptId}
            className="input"
            rows={2}
            maxLength={2000}
            value={data.titlePrompt}
            onChange={(e) => change({ titlePrompt: e.target.value })}
          />
        </div>
      )}
      <ModelField
        accounts={modelAccounts}
        catalog={suggestions}
        suggestionCount={data.bubbleCount + 1}
        target={data.suggestionModel}
        onChange={(suggestionModel) => change({ suggestionModel })}
      />
      <Row title={t("assist.bubbles")}>
        <NumberStepper
          label={t("assist.bubbles")}
          value={data.bubbleCount}
          min={0}
          max={6}
          onChange={(bubbleCount) => change({ bubbleCount })}
        />
      </Row>
      <div className="assist-save">
        {state === "saved" && (
          <span className="set-save" role="status">
            <Icon name="check" cls="sm" />
            {t("set.saved")}
          </span>
        )}
        {(state === "failed" || state === "invalid") && (
          <span role="alert">{t(state === "failed" ? "assist.failed" : "assist.invalid")}</span>
        )}
        <button type="button" className="btn primary" onClick={save}>
          {t(state === "busy" ? "common.loading" : "common.save")}
        </button>
      </div>
    </fieldset>
  );
}

function NumberStepper({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  const valid = Number.isInteger(value) && value >= min && value <= max;
  return (
    <span className="nstep pstep assist-stepper">
      <button
        type="button"
        className="nstep-b"
        aria-label={`${label} −1`}
        disabled={!valid || value === min}
        onClick={() => onChange(value - 1)}
      >
        <Icon name="minus" cls="sm" />
      </button>
      <label className="nstep-v">
        <input
          className="nstep-i"
          type="number"
          min={min}
          max={max}
          required
          inputMode="numeric"
          aria-label={label}
          aria-invalid={!valid}
          value={Number.isNaN(value) ? "" : value}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => onChange(e.target.valueAsNumber)}
        />
      </label>
      <button
        type="button"
        className="nstep-b"
        aria-label={`${label} +1`}
        disabled={!valid || value === max}
        onClick={() => onChange(value + 1)}
      >
        <Icon name="plus" cls="sm" />
      </button>
    </span>
  );
}

export function AssistanceSettings() {
  const t = useT();
  const [opened, setOpened] = useState(false);
  const sources = useHostTree((s) => s.hostSources)?.filter((s) => s.enabled) ?? [];
  const [selected, setSelected] = useState("");
  const key =
    sources.find((s) => s.key === selected)?.key ?? sources.find((s) => s.local)?.key ?? sources[0]?.key ?? "local";
  return (
    <div data-setting="set.assistance">
      <Disclosure
        onToggle={(open) => {
          if (open) setOpened(true);
        }}
        variant="section"
        className="set-disc-in-group"
        summary={t("set.assistance")}
      >
        {sources.length > 1 && <HostPicker sources={sources} value={key} onChange={setSelected} />}
        {opened && <AssistanceForm key={key} hostKey={key} />}
      </Disclosure>
    </div>
  );
}
