// Local, unpacked development build only. Never create a release asset here.
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildHost } from "./build.mjs";

const { values } = parseArgs({ options: { out: { type: "string" }, version: { type: "string", default: "0.0.1" } } });
if (!values.out) throw Error("pnpm plugins:host --out <empty directory> [--version <local build version>]");
// A locally built tree can include unpublished edits. The surrounding Host's
// revision would misidentify both manifests. Explicit nightly builds already
// require a release SHA and use their own packaging checks.
if (!values.version.includes("-nightly.")) delete process.env.RAMULUS_BUILD_SHA;
await buildHost({
  root: resolve(import.meta.dirname, "../../.."),
  dir: resolve(values.out),
  version: values.version,
  privatePlugins: true,
});
