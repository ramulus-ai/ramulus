/** Options shared by every adapter factory. */
export interface AdapterOptions {
  /** Environment for discovery and spawned Agent CLIs (defaults to `process.env`). */
  env: NodeJS.ProcessEnv;
  /** Host-owned directory containing the selected managed Agent releases. */
  managedRoot?: string;
  /** Host-owned bin directory containing the Host-matched `ramulus` CLI shim (prepended to child PATH only). */
  cliShimDir?: string;
}
