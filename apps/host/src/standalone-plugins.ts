// Only private and eligible Nightly standalone Hosts use this entry. Plain serve keeps
// the compiler, guest probes and trusted runtime out of the startup path.
if (process.argv[2] === "plugin-bun") {
  process.argv.splice(2, 1);
  await import("./install-plugin-bun.ts");
} else if (process.argv[2] === "start" || process.argv[2] === "doctor") {
  await import("./private-plugins.ts");
} else {
  await import("./main.ts");
}

export {};
