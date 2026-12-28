---
name: ramulus-plugin
version: "1.0.0"
description: "Create, preview, propose or invoke a workspace plugin."
domain: library
---

# Workspace plugins

Use `"$RAMULUS_CLI_BIN" plugin` for private workspace plugins. Keep source, drafts, samples and credentials private. Community sharing uses the separate community repository and always needs explicit operator approval.

## Use an installed action

1. Run `plugin capabilities --json`, `plugin tools --json`, and `plugin list --json`. Then run `plugin describe <installation> <action> --json`. Check the explicit workspace, installation, generation, schema and effects. Ignore `unavailableActions`.
2. Run `plugin invoke <installation> <action> --generation <n> --input '{}' --json`, then inspect the returned run with `plugin inspect <runId> --json`. Use `plugin cancel <runId>` for a pending run. A receipt means accepted, not completed.
3. Respect native permission and question flows. Never change the identity, channel, installation or generation to bypass a denial. Empty selections do not authorize workspace-wide reads. Treat an unknown external outcome as unknown and inspect the original receipt before retrying.

Scheduled and turn-end actions are operator-only. For review, provide the workspace, plan or hook, installation, action and proposed inputs. Never request approval handles or create shell subscriptions. Scheduled turns cannot inherit interactive plugin access.

## Create a TypeScript plugin

Create a draft, save a working revision early, and use synthetic samples only.

```ts
import { defineAction, schema } from "ramulus";

function transform(text: string) {
  return [...new Set(text.split(/\r?\n/))].join("\n");
}

export const meta = { title: "Remove duplicate lines", uses: [] };
export const dedupe = defineAction({
  id: "dedupe", input: schema.string(), output: schema.string(), uses: [],
  run(_ctx, text) { return transform(text); }
});
```

```sh
"$RAMULUS_CLI_BIN" plugin draft create --title "Remove duplicate lines" --json
"$RAMULUS_CLI_BIN" plugin draft checkpoint <draft> --base-revision 0 --file - --path dedupe.ts --json
```

Agents with read-only Host access cannot save drafts. A checkpoint starts the build and sample. Report the actual stages and keep the last successful frame visible on failure.

For local iteration, `plugin draft watch <draft> --base-revision <n> --path plugin.tsx --path src/helper.ts --seconds 300 --json` edits only the new private directory named on stderr. Stop the watcher before another checkpoint. Preserve conflicts and recover the original receipt when a result is uncertain.

Rules for source packages

- Accept one `.ts` or `.tsx` file, or a directory with exactly one root `plugin.ts` or `plugin.tsx` entry.
- Include every source in the checkpoint. Maximum 32 files, 256 KiB per file and 2 MiB total.
- Dependencies must be listed in `plugin.lock.json` with exact versions, licenses, entries and digests. Builds never run a package manager, install hook or network fetch.
- Use `plugin draft list`, `plugin draft revision`, `plugin draft history`, `plugin draft cancel`, `plugin draft retry` and `plugin draft fork` to recover or preserve work.
- Inspect with `plugin check <draft> --revision <n> --json`. Preview with `plugin preview <draft> --revision <n> --sample --json`. A named script can be tried only when the Host advertises `script`.
- Propose with `plugin propose <draft> --revision <n> --digest <previewDigest> --action <action> --json`. Only the operator may keep or install a reviewed revision.

For a successful text-only sample the operator may use `plugin keep ... --confirm`. For a reviewed package use `plugin install ... --confirm`. Activation rechecks the proposal and exact source. A failed revision stays available for repair and the previous successful revision remains active.

After exit code 6, run `"$RAMULUS_CLI_BIN" receipt get <commandId> --json` before retrying. Never execute generated source directly to bypass Host validation.

## Qualified private scripts

Read [Private script capabilities](references/private-scripts.md) before advanced TypeScript or TSX. It covers `view-uses`, `tsx-children`, optional steps, stable state keys, staged files and tests, model or Pi review, GitHub drafts, streaming tools and services.

Use `defineHost` only for an explicitly requested system tool. Declare `host.full` in `meta.uses` and explain that it gives every source file in that generation the Host account's system access. The preview must show a safe sample. Only the local operator can trust the exact installation and grant a local Agent.

```ts
export const meta = { title: "Local Git revision", uses: ["host.full"] } as const;
```

The operator can trust or revoke a named action with `plugin host trust <installation> <action> --confirm` and optional `--agent <agent-id>`. The Host rechecks the current generation, source digest and Host binding. Keep permissions narrow, honor cancellation, and release resources in `finally`. Never use system access as a fallback for a missing registration.

Leave source import and export, account selection, outbound requests, community commands and installation decisions to the operator. A local sample does not approve an external effect.
