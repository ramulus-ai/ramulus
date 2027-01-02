export declare function stageDesktopPluginFiles(root: string, resources: string): Promise<void>;
export declare function stageNightlyDesktopPluginFiles(
  root: string,
  resources: string,
  bunSource?: string,
): Promise<void>;
export declare function stagePluginFiles(
  root: string,
  dir: string,
  options?: { includeSnapshot?: boolean },
): Promise<void>;
