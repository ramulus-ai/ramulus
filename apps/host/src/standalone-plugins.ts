import { managedInstanceId } from "@ramulus/host-service/runtime";

// Only script-capable standalone builds use this entry. The supervisor bypasses
// the launcher on start and restart. Keep maintenance and opt-out launches plain.
const managed =
  process.argv.length === 6 && process.argv[2] === "--listen" && process.argv[4] === "--port" && managedInstanceId();
if (managed && !process.versions.electron) process.argv.splice(2, 0, "start");

if (managed && process.versions.electron) {
  await import("./desktop-plugins.ts");
} else if (process.argv[2] === "plugin-bun") {
  process.argv.splice(2, 1);
  await import("./install-plugin-bun.ts");
} else if (process.argv[2] === "start" || process.argv[2] === "doctor") {
  await import("./private-plugins.ts");
} else {
  await import("./main.ts");
}
