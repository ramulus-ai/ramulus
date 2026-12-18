// Controlled Electron Application Menu:
// - Provides standard macOS App/Edit/View/Window menus without hijacking Workbench shortcuts.
// - Never registers `role: "close"` (Cmd+W), `role: "reload"` (Cmd+R), or Chromium `webFrame` zoom accelerators.
import { RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopMenuAction } from "@ramulus/workbench-ui";
import type { ShortcutPrefs } from "@ramulus/workbench-ui/shortcuts";
import type { BaseWindow, MenuItemConstructorOptions } from "electron";
import { DESKTOP_MENU_COPY, DESKTOP_TRAY_COPY, normalizeDesktopLocale, STUDIO_LABEL } from "./i18n.ts";

export interface BuildMenuOptions {
  platform?: NodeJS.Platform;
  isDev?: boolean;
  locale?: Locale;
  productName?: string;
  distribution?: "stable" | "beta" | "nightly";
  bindings?: ShortcutPrefs["bindings"];
  windowActions?: { closeWorkbench: () => void; quitDesktop: () => void };
  onAction: (action: DesktopMenuAction, win: BaseWindow | undefined) => void;
  onStudio?: () => void;
  onOpenExternal?: (url: string) => void;
}

export function buildDesktopMenuTemplate(opts: BuildMenuOptions): MenuItemConstructorOptions[] {
  const isMac = (opts.platform ?? process.platform) === "darwin";
  const resolvedLocale = normalizeDesktopLocale(opts.locale);
  const copy = DESKTOP_MENU_COPY[resolvedLocale];
  const productName = opts.productName ?? "Ramulus";
  const hint = (action: keyof ShortcutPrefs["bindings"], accelerator: string) =>
    opts.bindings?.[action] ? {} : { accelerator, registerAccelerator: false };
  const webAppUrl = opts.distribution === "nightly" ? RAMULUS_URLS.webAppNightly : RAMULUS_URLS.webApp;
  const dispatch = (action: DesktopMenuAction) => (_item: unknown, win: BaseWindow | undefined) => {
    opts.onAction(action, win);
  };
  const openUrl = (url: string) => () => {
    opts.onOpenExternal?.(url);
  };
  const quitItems: MenuItemConstructorOptions[] = opts.windowActions
    ? [
        {
          label: copy.closeWorkbench,
          accelerator: "CmdOrCtrl+Q",
          click: opts.windowActions.closeWorkbench,
        },
        {
          label: DESKTOP_TRAY_COPY[resolvedLocale].quit.replaceAll("Ramulus", productName),
          click: opts.windowActions.quitDesktop,
        },
      ]
    : [{ role: "quit" }];

  const appMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: productName,
          submenu: [
            { role: "about" },
            { type: "separator" },
            {
              label: copy.settings,
              ...hint("open-settings", "CmdOrCtrl+,"),
              click: dispatch("open-settings"),
            },
            {
              label: copy.shortcuts,
              click: dispatch("open-keys"),
            },
            { type: "separator" },
            { role: "services" },
            { type: "separator" },
            { role: "hide" },
            { role: "hideOthers" },
            { role: "unhide" },
            { type: "separator" },
            ...quitItems,
          ],
        },
      ]
    : [];

  const fileMenu: MenuItemConstructorOptions = {
    label: copy.file,
    submenu: [
      {
        label: copy.newAgent,
        ...hint("new-agent", "CmdOrCtrl+T"),
        click: dispatch("new-agent"),
      },
      {
        label: copy.newTerminal,
        ...hint("new-terminal", "CmdOrCtrl+Shift+T"),
        click: dispatch("new-terminal"),
      },
      {
        label: copy.newBrowser,
        click: dispatch("new-browser"),
      },
      ...(opts.onStudio ? [{ label: STUDIO_LABEL[resolvedLocale], click: opts.onStudio }] : []),
      { type: "separator" },
      {
        label: copy.openFolder,
        ...hint("open-folder", "CmdOrCtrl+O"),
        click: dispatch("open-folder"),
      },
      ...(isMac
        ? []
        : [
            { type: "separator" as const },
            {
              label: copy.settings,
              ...hint("open-settings", "CmdOrCtrl+,"),
              click: dispatch("open-settings"),
            },
            ...quitItems,
          ]),
    ],
  };

  const editMenu: MenuItemConstructorOptions = {
    label: copy.edit,
    submenu: [
      { role: "undo" },
      { role: "redo" },
      { type: "separator" },
      { role: "cut" },
      { role: "copy" },
      { role: "paste" },
      ...(isMac ? [{ role: "pasteAndMatchStyle" as const }] : []),
      { role: "delete" },
      { role: "selectAll" },
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: copy.view,
    submenu: [
      {
        label: copy.commandPalette,
        ...hint("command-palette", "CmdOrCtrl+K"),
        click: dispatch("command-palette"),
      },
      {
        label: copy.cheatsheet,
        ...hint("shortcuts-cheatsheet", "CmdOrCtrl+/"),
        click: dispatch("shortcuts-cheatsheet"),
      },
      { type: "separator" },
      {
        label: copy.actualSize,
        ...hint("zoom-reset", "CmdOrCtrl+0"),
        click: dispatch("zoom-reset"),
      },
      {
        label: copy.zoomIn,
        ...hint("zoom-in", "CmdOrCtrl+="),
        click: dispatch("zoom-in"),
      },
      {
        label: copy.zoomOut,
        ...hint("zoom-out", "CmdOrCtrl+-"),
        click: dispatch("zoom-out"),
      },
      { type: "separator" },
      { role: "togglefullscreen" },
      ...(opts.isDev ? [{ type: "separator" as const }, { role: "toggleDevTools" as const }] : []),
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    ...(isMac ? { role: "windowMenu" as const } : {}),
    label: copy.window,
    submenu: [
      { role: "minimize" },
      { role: "zoom" },
      ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : []),
    ],
  };

  const helpMenu: MenuItemConstructorOptions = {
    role: "help",
    label: copy.help,
    submenu: [
      {
        label: copy.website,
        click: openUrl(ramulusSiteUrl("/", resolvedLocale)),
      },
      {
        label: copy.docs,
        click: openUrl(ramulusSiteUrl("/docs/", resolvedLocale)),
      },
      {
        label: copy.webApp.replace("ramulus.app", new URL(webAppUrl).hostname),
        click: openUrl(webAppUrl),
      },
      { type: "separator" },
      {
        label: copy.github,
        click: openUrl(RAMULUS_URLS.github),
      },
      {
        label: copy.reportIssue,
        click: openUrl(RAMULUS_URLS.githubIssues),
      },
      { type: "separator" },
      {
        label: copy.cheatsheet,
        click: dispatch("shortcuts-cheatsheet"),
      },
    ],
  };

  return [...appMenu, fileMenu, editMenu, viewMenu, windowMenu, helpMenu];
}
