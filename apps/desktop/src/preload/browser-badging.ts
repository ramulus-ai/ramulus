import { contextBridge } from "electron";
import { omitBrowserBadging } from "../shared/browser-badging.ts";

// Electron routes web badges to the entire application, even from hidden pages
// without notification permission. Browser guests have no app icon of their own.
contextBridge.executeInMainWorld({ func: omitBrowserBadging });
