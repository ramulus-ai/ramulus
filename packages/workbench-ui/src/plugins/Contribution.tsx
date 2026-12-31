import { readPublishedPlugin } from "@ramulus/client";
import {
  canContributePlugin,
  decodePluginJson,
  PluginContribution,
  PluginCredit,
  PluginCredits,
  type PluginDependencyChanges,
  type PluginDraft,
  type PluginRegistryPage,
  type PluginSourceBundle,
  pluginContributionCatalog,
  pluginContributionCreate,
  pluginContributionFiles,
  pluginContributionPath,
  pluginContributionUpdate,
  pluginDependencyChanges,
  pluginLockPath,
  pluginRegistryLimit,
  pluginRepository,
  readPluginDependencies,
  verifyPluginContribution,
} from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { openExternalUrl, saveClientFileDetailed } from "../platform-io.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardDone, WizardFacts, WizardFooter, WizardHead, WizardStep } from "../ui/Wizard.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { SourcePicker } from "./SourcePicker.tsx";
import { DependencyChanges } from "./VersionChanges.tsx";

function suggestSlug(title: string) {
  const candidate = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 48)
    .replace(/^-|-$/g, "");
  return PluginContribution.shape.slug.safeParse(candidate).success ? candidate : "";
}

// Git must see the exact bytes of the selected base, including a possible UTF-8 BOM.
const catalogJson = (text: string) => text.replace(/^\uFEFF/, "");

// A native Save As name may contain shell syntax. Only include safe names in copyable commands.
function patchArgument(filename: string) {
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}._ ()-]*$/u.test(filename)) return null;
  return /[ ()]/.test(filename) ? `"${filename}"` : filename;
}

type Catalog = { text: string; conflictSlug?: string } & (
  | { file: File; page?: never }
  | { file?: never; page: PluginRegistryPage }
);

export function Contribution({
  target,
  draft,
  published,
  close,
}: {
  target: PluginTarget;
  draft: PluginDraft;
  published?: boolean;
  close: () => void;
}) {
  const t = useT(),
    locale = useLocale();
  const [slug, setSlug] = useState(() => suggestSlug(draft.title));
  const [summary, setSummary] = useState("");
  const [attribution, setAttribution] = useState("");
  const [license, setLicense] = useState("");
  const [step, setStep] = useState<"edit" | "update" | "review" | "done">("edit");
  const [prior, setPrior] = useState<{ name: string; read?: () => Promise<PluginSourceBundle> }>();
  const [update, setUpdate] = useState<Awaited<ReturnType<typeof pluginContributionUpdate>> & { baseDigest: string }>();
  const [dependencies, setDependencies] = useState<PluginDependencyChanges>([]);
  const [reviewedSource, setReviewedSource] = useState<PluginSourceBundle>();
  const [savedPatch, setSavedPatch] = useState<string>();
  const argument = savedPatch && patchArgument(savedPatch);
  const [error, setError] = useState<
    | "plugins.reviewStale"
    | "plugins.bundleInvalid"
    | "media.downloadFailed"
    | "plugins.submit.unchanged"
    | "plugins.submit.mismatch"
    | "plugins.submit.offline"
  >();
  const [busy, setBusy] = useState(false);
  const [catalog, setCatalog] = useState<Catalog>();
  const [catalogError, setCatalogError] = useState<"plugins.submit.invalidCatalog" | "plugins.submit.conflict">();
  const picker = useRef<HTMLInputElement>(null);
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  const validSlug = PluginContribution.shape.slug.safeParse(slug).success;
  const validated = PluginContribution.safeParse({
    slug,
    summary: summary.trim(),
    attribution: attribution.trim(),
    license,
  });
  const { api, workspaceId, session } = target;
  const revision = t("plugins.revision", { n: draft.revision.toLocaleString(locale) });
  const credit = update?.contribution ?? validated.data;
  const path = pluginContributionPath(credit?.slug ?? slug, draft.files);
  const actions = draft.actionPermissions ?? [];
  const permissions =
    actions.length > 1 && actions.every(({ uses }) => !uses.length)
      ? [{ id: new Intl.ListFormat(locale).format(actions.map(({ id }) => id)), uses: [] }]
      : actions;
  const clearCatalog = () => {
    if (catalog?.page) setPrior(undefined);
    setError(undefined);
    setCatalogError(undefined);
    setCatalog(undefined);
  };
  const readCatalog = async (file: File) => {
    if (file.name !== "catalog.json" || file.size > pluginRegistryLimit) throw Error("invalid_metadata");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
  };
  const chooseCatalog = async (file?: File) => {
    if (busy || job.current || (!file && !published)) return;
    job.current = new AbortController();
    const signal = AbortSignal.any([session, job.current.signal]);
    setError(undefined);
    setBusy(true);
    clearCatalog();
    let selected: Catalog | undefined;
    try {
      if (file) selected = { file, text: await readCatalog(file) };
      else {
        const page = await api.registry(workspaceId, "contribution", signal);
        if (!page.catalog || !page.registry.commit || page.status !== "current") throw Error("unavailable");
        selected = { page, text: page.catalog };
        setPrior(undefined);
      }
      signal.throwIfAborted();
      const text = catalogJson(selected.text);
      if (step === "update") decodePluginJson(text, PluginCredits, pluginRegistryLimit);
      else if (step === "review" && validated.success) pluginContributionCatalog(validated.data, text);
      setCatalog(selected);
    } catch (e) {
      if (signal.aborted) return;
      if (selected && e instanceof Error && e.message === "catalog_conflict") {
        setCatalog({ ...selected, conflictSlug: slug });
        setCatalogError("plugins.submit.conflict");
      } else if (file) setCatalogError("plugins.submit.invalidCatalog");
      else setError("plugins.submit.offline");
    } finally {
      job.current = null;
      setBusy(false);
    }
  };
  const prepare = async (asZip = false) => {
    if (busy || catalogError || job.current) return;
    job.current = new AbortController();
    const signal = AbortSignal.any([session, job.current.signal]);
    setBusy(true);
    setError(undefined);
    let saving = false;
    try {
      if (step === "edit") {
        if (draft.files.some(({ path }) => path === pluginLockPath || path.startsWith("vendor/"))) {
          const bundle = await api.exportSource(workspaceId, draft.draftId, draft.revision, signal);
          await verifyPluginContribution(draft, bundle, hashSource);
          const bundled = await readPluginDependencies(bundle.files, hashSource);
          signal.throwIfAborted();
          setDependencies(pluginDependencyChanges([], bundled));
          setReviewedSource(bundle);
        }
        setStep("review");
        return;
      }
      if (catalog?.file && (await readCatalog(catalog.file).catch(() => null)) !== catalog.text) {
        setCatalogError("plugins.submit.invalidCatalog");
        return;
      }
      if (step === "update") {
        if (!prior || !catalog) return;
        if (catalog.conflictSlug && prior.name.replace(/\.tsx?$/, "") !== catalog.conflictSlug) {
          setError("plugins.submit.mismatch");
          return;
        }
        let base: PluginSourceBundle;
        if (catalog.page) {
          const entry = catalog.page.registry.entries.find((item) => item.path === prior.name);
          if (!entry) throw Error("catalog_missing");
          try {
            base = await readPublishedPlugin(api, workspaceId, catalog.page, entry, hashSource, signal);
          } catch {
            clearCatalog();
            setError("plugins.submit.offline");
            return;
          }
        } else if (prior.read) base = await prior.read();
        else throw Error("catalog_missing");
        const bundle = await api.exportSource(workspaceId, draft.draftId, draft.revision, signal);
        const review = await pluginContributionUpdate(
          draft,
          bundle,
          catalogJson(catalog.text),
          { name: prior.name, bundle: base },
          hashSource,
        );
        signal.throwIfAborted();
        if (!review.patch) {
          setError("plugins.submit.unchanged");
          return;
        }
        const bundled = await readPluginDependencies(bundle.files, hashSource);
        signal.throwIfAborted();
        setDependencies(pluginDependencyChanges([], bundled));
        setUpdate({ ...review, baseDigest: base.sourceDigest });
        setStep("review");
        return;
      }
      if (step !== "review" || !credit) return;
      let blob: Blob;
      const patch = !!update || (!!catalog && !asZip);
      if (update) {
        // A published base is immutable. A local file may have changed since review.
        if (
          !catalog ||
          !prior ||
          (!catalog.page && (await prior.read?.().catch(() => null))?.sourceDigest !== update.baseDigest)
        ) {
          setError("plugins.reviewStale");
          return;
        }
        blob = new Blob([update.patch], { type: "text/x-patch" });
      } else {
        const bundle = reviewedSource ?? (await api.exportSource(workspaceId, draft.draftId, draft.revision, signal));
        if (catalog && !asZip) {
          const created = await pluginContributionCreate(draft, bundle, credit, catalog.text, hashSource);
          blob = new Blob([created.patch], { type: "text/x-patch" });
        } else {
          const entries = await pluginContributionFiles(
            draft,
            bundle,
            credit,
            hashSource,
            // A published snapshot can lag behind the author's fork. Never replace its catalog from a ZIP.
            catalog?.file ? catalogJson(catalog.text) : undefined,
          );
          const { zipSync } = await import("fflate");
          blob = new Blob([new Uint8Array(zipSync(entries, { level: 0 }))], { type: "application/zip" });
        }
      }
      const current = await api.draft(workspaceId, draft.draftId, signal);
      if (
        !canContributePlugin(current) ||
        current.revision !== draft.revision ||
        current.sourceDigest !== draft.sourceDigest ||
        current.previewDigest !== draft.previewDigest ||
        current.title !== draft.title
      ) {
        setError("plugins.reviewStale");
        return;
      }
      signal.throwIfAborted();
      saving = true;
      const filename = `${credit.slug}.${patch ? "patch" : "zip"}`;
      const result = await saveClientFileDetailed({ filename, blob, mode: "save-as" });
      if (result.saved) {
        setReviewedSource(undefined);
        if (patch) setSavedPatch(result.filename || filename);
        setStep("done");
      } else if (!result.canceled) setError("media.downloadFailed");
    } catch (cause) {
      setError(
        saving
          ? "media.downloadFailed"
          : cause instanceof Error && cause.message === "draft_conflict"
            ? "plugins.reviewStale"
            : cause instanceof Error && cause.message === "catalog_missing"
              ? "plugins.submit.mismatch"
              : "plugins.bundleInvalid",
      );
    } finally {
      job.current = null;
      setBusy(false);
    }
  };
  const catalogPicker = (
    <div className="plugin-line">
      <input
        ref={picker}
        type="file"
        hidden
        accept=".json"
        aria-label={t(step === "update" ? "plugins.submit.catalog" : "plugins.submit.attach")}
        disabled={busy}
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void chooseCatalog(file);
        }}
      />
      {catalog && !catalogError ? (
        <code className="plugin-contribution-id" dir="ltr">
          {catalog.page ? `GitHub · ${catalog.page.registry.commit?.slice(0, 8)} · ` : null}
          catalog.json{step === "review" ? ` + ${slug}` : null}
        </code>
      ) : (
        <>
          {published ? (
            <button className="btn sm" type="button" disabled={busy} onClick={() => void chooseCatalog()}>
              {t("plugins.submit.published")}
            </button>
          ) : null}
          <button className="btn sm" type="button" disabled={busy} onClick={() => picker.current?.click()}>
            {t(step === "update" || published ? "plugins.submit.catalog" : "plugins.submit.attach")}
          </button>
        </>
      )}
      {catalog || catalogError ? (
        <button type="button" className="btn sm" disabled={busy} onClick={clearCatalog}>
          {t("common.clear")}
        </button>
      ) : null}
    </div>
  );
  const startUpdate = () => {
    if (catalog?.page && catalog.conflictSlug) {
      const item = catalog.page.registry.entries.find((e) => e.id === catalog.conflictSlug);
      if (item) setPrior({ name: item.path });
    }
    setCatalogError(undefined);
    setError(undefined);
    setStep("update");
  };
  return (
    <div className="wiz-form">
      <WizardStep stepKey={step}>
        {step === "edit" ? (
          <>
            <WizardHead title={`${draft.title} · ${revision}`} sub={t("plugins.submit.local")} />
            <div className="plugin-line">
              <button type="button" className="btn sm" disabled={busy} onClick={startUpdate}>
                {t("plugins.submit.update")}
              </button>
            </div>
            <label className="field">
              <span>{t("plugins.submit.slug")}</span>
              <input
                className="input mono"
                disabled={busy}
                dir="ltr"
                autoComplete="off"
                placeholder="my-plugin"
                spellCheck={false}
                maxLength={48}
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
              />
              {slug && !validSlug ? (
                <span className="plugin-warning" role="status">
                  {t("plugins.submit.slugHint")}
                </span>
              ) : null}
            </label>
            <label className="field">
              <span>{t("plugins.submit.summary")}</span>
              <input
                className="input"
                disabled={busy}
                value={summary}
                maxLength={256}
                onChange={(e) => setSummary(e.target.value)}
              />
            </label>
            <label className="field">
              <span>{t("plugins.submit.credit")}</span>
              <input
                className="input"
                disabled={busy}
                value={attribution}
                maxLength={256}
                onChange={(e) => setAttribution(e.target.value)}
              />
            </label>
            <label className="field">
              <span>{t("plugins.submit.license")}</span>
              <select className="input" disabled={busy} value={license} onChange={(e) => setLicense(e.target.value)}>
                <option value="" disabled>
                  —
                </option>
                {PluginCredit.shape.license.options.map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
            {license && validSlug && summary.trim() && attribution.trim() && !validated.success ? (
              <span className="plugin-warning" role="alert">
                {t("plugins.submit.private")}
              </span>
            ) : null}
          </>
        ) : step === "update" ? (
          <>
            <WizardHead
              title={t("plugins.submit.update")}
              sub={t(published ? "plugins.submit.choosePublished" : "plugins.submit.chooseBase")}
            />
            {catalogPicker}
            {catalogError ? (
              <span className="plugin-warning" role="alert">
                {t(catalogError)}
              </span>
            ) : null}
            {catalog?.page ? (
              <label className="field">
                <span>{t("plugins.submit.slug")}</span>
                <select
                  className="input"
                  disabled={busy || !!catalog.conflictSlug}
                  value={prior?.name ?? ""}
                  onChange={(e) => {
                    setPrior({ name: e.target.value });
                    setError(undefined);
                  }}
                >
                  <option value="" disabled>
                    —
                  </option>
                  {catalog.page.registry.entries.map((entry) => (
                    <option key={entry.id} value={entry.path}>
                      {entry.title} · {entry.id}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <SourcePicker
                checkout
                disabled={busy}
                onExcess={() => {
                  setPrior(undefined);
                  setError(undefined);
                }}
                choose={(read, name) => {
                  setPrior({ read, name });
                  setError(undefined);
                }}
              />
            )}
            {prior ? (
              <code className="plugin-contribution-id" dir="ltr">
                plugins/{prior.name}
              </code>
            ) : null}
          </>
        ) : step === "review" && credit ? (
          <>
            <WizardHead title={t("plugins.exportPreview")} sub={t("plugins.exportWarning")} />
            {draft.actionPermissions?.some(({ uses }) => uses.includes("host.full")) ? (
              <strong className="plugin-warning">{t("plugins.systemAccess")}</strong>
            ) : !draft.actionPermissions ? (
              <span className="plugin-warning">{t("plugins.permissionsUnavailable")}</span>
            ) : null}
            <WizardFacts
              cls="plugin-contribution-facts"
              items={[
                { label: t("files.pathLabel"), value: path, mono: true },
                { label: t("plugins.submit.summary"), value: credit.summary },
                { label: t("plugins.submit.credit"), value: credit.attribution },
                { label: t("plugins.submit.license"), value: credit.license },
                { label: revision, value: draft.sourceDigest?.slice(0, 12), mono: true },
                ...(update && catalog?.page
                  ? [{ label: "GitHub", value: catalog.page.registry.commit?.slice(0, 8), mono: true }]
                  : []),
                ...permissions.map(({ id, uses }) => ({
                  label: <span dir="ltr">{id}</span>,
                  value: uses.join(", ") || t("plugins.noExtraPermissions"),
                })),
              ]}
            />
            <DependencyChanges changes={dependencies} bundled />
            {update ? (
              <>
                <WizardFacts
                  cls="plugin-contribution-facts"
                  items={update.changes.map(({ path, kind }) => ({
                    label: <span>{t(`plugins.changes.${kind}`)}</span>,
                    value: <bdi dir="ltr">{path}</bdi>,
                    mono: true,
                  }))}
                />
                {catalogError ? (
                  <span className="plugin-warning" role="alert">
                    {t(catalogError)}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                {draft.files.length > 1 ? (
                  <Disclosure summary={t("changes.fileCount", { n: draft.files.length })} bodyClassName="plugin-stack">
                    {draft.files.map((f) => (
                      <code className="plugin-contribution-id" dir="ltr" key={f.path}>
                        {f.path}
                      </code>
                    ))}
                  </Disclosure>
                ) : null}
                {catalogPicker}
                {catalogError ? (
                  <span className="plugin-warning" role="alert">
                    {t(catalogError)}
                    {catalogError === "plugins.submit.conflict" ? (
                      <button type="button" className="btn sm" onClick={startUpdate}>
                        {t("plugins.submit.update")}
                      </button>
                    ) : null}
                  </span>
                ) : catalog ? (
                  <div className="plugin-line">
                    {catalog.file ? (
                      <span role="status">{t("plugins.submit.merged")}</span>
                    ) : (
                      <code dir="ltr">ZIP · catalog.entry.json</code>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy || error === "plugins.reviewStale"}
                      onClick={() => void prepare(true)}
                    >
                      {t("plugins.submit.save")}
                    </button>
                  </div>
                ) : (
                  <code dir="ltr">catalog.entry.json → catalog.json</code>
                )}
              </>
            )}
          </>
        ) : (
          <WizardDone
            title={t("plugins.submit.ready")}
            sub={
              <>
                {savedPatch ? (
                  <>
                    {t("plugins.submit.apply")}
                    <br />
                    {argument ? (
                      <>
                        <code dir="ltr">git apply --check {argument}</code>
                        <br />
                        <code dir="ltr">git apply {argument}</code>
                      </>
                    ) : (
                      <bdi>{t("file.savedToast", { name: savedPatch })}</bdi>
                    )}
                  </>
                ) : (
                  t(catalog?.file ? "plugins.submit.check" : "plugins.submit.merge")
                )}
                <br />
                <code dir="ltr">{pluginRepository}</code>
              </>
            }
            actions={
              <button
                className="btn"
                type="button"
                onClick={() => openExternalUrl(`https://github.com/${pluginRepository}/blob/main/CONTRIBUTING.md`)}
              >
                {t("plugins.contribute")}
              </button>
            }
          />
        )}
        {error ? (
          <span className="plugin-warning" role="alert">
            {t(error)}
          </span>
        ) : null}
      </WizardStep>
      {step === "done" ? (
        <WizardFooter primaryType="button" primaryLabel={t("common.close")} onPrimary={close} />
      ) : (
        <WizardFooter
          onCancel={close}
          cancelDisabled={busy}
          onBack={
            step !== "edit"
              ? () => {
                  if (!update || catalogError) clearCatalog();
                  if (step === "update") setPrior(undefined);
                  setStep(update ? "update" : "edit");
                  setUpdate(undefined);
                  setDependencies([]);
                  setReviewedSource(undefined);
                  setError(undefined);
                }
              : undefined
          }
          backDisabled={busy}
          primaryType="button"
          primaryBusy={busy}
          primaryArrow={step !== "review"}
          primaryLabel={
            step !== "review"
              ? t("wizard.next")
              : t(update || (catalog && !catalogError) ? "plugins.submit.patch" : "plugins.submit.save")
          }
          primaryDisabled={
            !!catalogError || (step === "update" ? !catalog || !prior : !credit) || error === "plugins.reviewStale"
          }
          onPrimary={() => void prepare()}
        />
      )}
    </div>
  );
}
