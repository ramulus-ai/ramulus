import type { HostClient } from "@ramulus/client";
import type { NativeApps, NativeDeviceAction } from "@ramulus/core";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { copyClientText } from "../platform-io.ts";
import { useShell } from "../shell/context.ts";
import { EntityAvatar } from "../ui/EntityAvatar.tsx";
import type { MenuItem } from "../ui/overlays.tsx";

import { type ArtworkReader, DeviceArtwork } from "./DeviceArtwork.tsx";
import { DeviceLoading, DeviceRefresh } from "./DeviceStatus.tsx";

type Props = {
  artwork?: ArtworkReader;
  developerOnly?: boolean;
  devices: NonNullable<HostClient["nativeDevices"]>;
  id: string;
  active: boolean;
  visible: boolean;
  busy: boolean;
  revision: number;
  perform: (action: NativeDeviceAction) => Promise<void>;
  install?: ((file: File) => void) | undefined;
};

export const DeviceApps = memo(
  function DeviceApps({
    devices,
    id,
    active,
    visible,
    busy,
    revision,
    perform,
    install,
    artwork,
    developerOnly,
  }: Props) {
    const t = useT();
    const api = useShell();
    const input = useRef<HTMLInputElement>(null);
    const [query, setQuery] = useState("");
    const updated = useRef(0);
    const [loaded, setLoaded] = useState<number | null>(null);
    const locale = useLocale();
    const [list, setList] = useState<NativeApps | null>(null);
    const rows = useMemo(() => {
      if (!list) return [];
      const details = new Map(list.details?.map((app) => [app.id, app]));
      const sort = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
      return list.apps
        .map((appId) => {
          const meta = details.get(appId);
          const parts = appId.split(".");
          const suffix = parts.at(-1) ?? appId;
          const fallback =
            /^(?:debug|dev|test|development|release|staging)$/i.test(suffix) && parts.length > 2
              ? parts.slice(-2).join(".")
              : suffix;
          const title = meta?.label ?? fallback;
          return {
            appId,
            title,
            version: meta?.version,
            search: [title, appId, meta?.version].join(" ").toLowerCase(),
          };
        })
        .sort((a, b) => sort.compare(a.title, b.title));
    }, [list, locale]);
    const [failed, setFailed] = useState(false);
    const state = loaded !== revision ? "loading" : failed ? "error" : "ready";
    useEffect(() => {
      if (visible && state === "ready" && Date.now() - updated.current >= 30000) setLoaded(null);
      const read = devices.apps;
      if (!visible || !read || state !== "loading") return;
      const controller = new AbortController();
      const { signal } = controller;

      queueMicrotask(async () => {
        if (signal.aborted) return;
        try {
          const apps = await read(id, signal);
          if (signal.aborted) return;
          updated.current = Date.now();
          setList(apps);
          setFailed(false);
        } catch {
          if (signal.aborted) return;
          setFailed(true);
        }
        setLoaded(revision);
      });
      return () => controller.abort();
    }, [devices, id, visible, revision, state]);

    const needle = query.trim().toLowerCase();
    const matches = needle ? rows.filter(({ search }) => search.includes(needle)) : rows;
    const disabled = busy || state !== "ready";
    const act = (appId: string, operation: Extract<NativeDeviceAction, { kind: "app" }>["operation"]) =>
      void perform({ kind: "app", id, appId, operation });
    function menu(appId: string): MenuItem[] {
      return [
        {
          label: t("entityChip.copyId"),
          icon: "copy",
          run: async () => {
            const ok = await copyClientText(appId, api.platform);
            api.overlays.toast(t(ok ? "preview.copied" : "common.copyFailed"));
          },
        },
        ...(developerOnly
          ? []
          : [
              { sep: true as const },
              { label: t("mobileTools.terminate"), icon: "stop" as const, run: () => act(appId, "terminate") },
            ]),
        ...(install
          ? [{ label: t("mobileTools.clear"), icon: "reset" as const, danger: true, run: () => act(appId, "clear") }]
          : []),
        { sep: true },
        { label: t("mobileTools.uninstall"), icon: "trash", danger: true, run: () => act(appId, "uninstall") },
      ];
    }
    if (!active && loaded === null) return null;
    return (
      <section
        hidden={!active}
        className="device-journal device-apps"
        aria-label={active ? t(developerOnly ? "mobileTools.developerApps" : "mobileTools.apps") : undefined}
      >
        <div className="device-app-heading">
          <strong>{t(developerOnly ? "mobileTools.developerApps" : "mobileTools.apps")}</strong>
          <output aria-hidden={!list || undefined}>{new Intl.NumberFormat(locale).format(matches.length)}</output>
        </div>
        <div className="device-log-tools">
          <div className="input-wrap device-log-filter">
            <Icon name="search" cls="sm" />
            <input
              type="search"
              value={query}
              autoComplete="off"
              spellCheck={false}
              aria-label={t("mobileTools.findApp")}
              placeholder={t("shell.search")}
              onChange={(e) => setQuery(e.target.value)}
            />
            {query && (
              <button type="button" className="ibtn" aria-label={t("common.clear")} onClick={() => setQuery("")}>
                <Icon name="x" />
              </button>
            )}
          </div>
          <DeviceRefresh
            pending={state === "loading"}
            hasData={list !== null}
            retry={state === "error"}
            disabled={busy}
            onRefresh={() => setLoaded(null)}
          />
          {install && (
            <>
              <input
                type="file"
                hidden
                ref={input}
                accept=".apk,application/vnd.android.package-archive"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = "";
                  if (file) install(file);
                }}
              />
              <button type="button" className="btn device-apk" disabled={busy} onClick={() => input.current?.click()}>
                <Icon name="plus" cls="sm" />
                {t("mobileTools.installApk")}
              </button>
            </>
          )}
        </div>
        {state === "error" && (
          <span className="device-issue" role="alert">
            {t("mobileTools.appsFailed")}
          </span>
        )}
        {state === "loading" && !list && <DeviceLoading kind="apps" />}
        {list && state !== "error" && !matches.length && (
          <div className="device-app-empty" role="status">
            <Icon name={needle ? "search" : "panels"} />
            <strong>
              {t(needle ? "term.searchNoMatch" : developerOnly ? "mobileTools.noDeveloperApps" : "mobileTools.noApps")}
            </strong>
            {!needle && install && <span>{t("mobileTools.dropApk")}</span>}
          </div>
        )}
        {!!matches.length && (
          <div className="device-app-scroll">
            <div className="device-choices">
              {matches.map(({ appId, title, version }) => {
                return (
                  <div className="device-entry" key={appId}>
                    <div className="device-choice">
                      <DeviceArtwork
                        key={version ?? appId}
                        read={artwork}
                        visible={visible && state !== "error"}
                        target={{ kind: "appIcon", appId, id }}
                      >
                        <EntityAvatar name={title} seed={appId} size="lg" className="device-app-icon" />
                      </DeviceArtwork>
                      <span>
                        <span className="device-app-title">
                          <b className="ell" dir="auto">
                            {title}
                          </b>
                          {version && (
                            <span
                              className="ell"
                              data-tip={t(
                                id.startsWith("android:") ? "mobileTools.appBuild" : "mobileTools.appVersion",
                                {
                                  version,
                                },
                              )}
                            >
                              <span className="device-version-full">
                                {t(id.startsWith("android:") ? "mobileTools.appBuild" : "mobileTools.appVersion", {
                                  version,
                                })}
                              </span>
                              <span className="device-version-compact">{version}</span>
                            </span>
                          )}
                        </span>
                        <small className="ell" data-tip={appId}>
                          {appId}
                        </small>
                      </span>
                    </div>
                    <button
                      type="button"
                      className="ibtn device-start"
                      data-tip={t("mobileTools.launch")}
                      disabled={disabled}
                      aria-label={`${t("mobileTools.launch")} · ${appId}`}
                      onClick={() => act(appId, "launch")}
                    >
                      <Icon name="play" />
                    </button>
                    <button
                      type="button"
                      className="ibtn"
                      aria-haspopup="menu"
                      disabled={disabled}
                      aria-label={`${t("common.more")} · ${appId}`}
                      onClick={(e) =>
                        api.overlays.menu(e.currentTarget, menu(appId), { align: "end", focus: e.detail === 0 })
                      }
                    >
                      <Icon name="more" />
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    );
  },
  (previous, next) => !previous.active && !next.active,
);
