---
name: ramulus-plugin
version: "1.0.0"
description: "Create, preview, propose or invoke a workspace plugin."
domain: library
---

# Workspace plugins

Look for an existing action before creating a plugin. Keep new work local by default. For a community contribution, prepare only the reviewed source and synthetic samples for the separate community repository. Public sharing and pull requests need explicit authorization. Keep user data, draft exports, credentials and real workspace samples private.

Use `"$RAMULUS_CLI_BIN" plugin` in the current workspace. A private plugin is separate from an external Agent adapter or a Claude, Codex or Pi Library bundle.

## Use an installed action

1. Run `plugin capabilities --json` to check the Host entry kinds, then `plugin tools --json` to discover Agent-callable actions. Run `plugin list --json`, then `plugin describe <installation> <action> --json`. Select an explicit workspace, installation and current generation. Check the input and effects. Tool IDs include the installation and action, so never substitute a same-named action from another plugin. Skip entries in `unavailableActions` and keep working actions available.
2. Run `plugin invoke <installation> <action> --generation <n> --input '{}' --json`. Read the accepted run with `plugin inspect <runId> --json`. Use `plugin cancel <runId>` to stop it. A receipt confirms acceptance. Check the run status before reporting completion.
3. A rejected permission ends the operation. Ask through the native question protocol when a decision is required. Never change the channel, identity or entry to evade a restriction.

A file, current diff or structured result in the Workbench can launch an action with a precise selection. Keep the same installation, generation and scope when guiding the user. An empty selection never authorizes a workspace-wide read. The operator can pin a compatible panel and review recent calls in Details. Closing its view releases temporary data. A successful script can still have an unknown external outcome. Check the existing receipt and remote status before proposing another request. Never include a view lease, approval handle, private setting or request body in a support report.

For a scheduled follow-up, give the operator the workspace ID, Plan ID, installation, action and proposed inputs. Only an operator on a local Host advertising `schedule-success-v1` can review, approve, list or revoke a subscription with `plugin automation`. Choose an action requiring only change metadata and no optional steps. Scheduled turns cannot inherit interactive plugin access. Never request approval handles or use another identity.

For a turn-end action on a Host advertising `turn-end-v1`, provide the local operator with the intended top-level Agent ID, workspace, installation, action, inputs and limits. Only the local operator can use `plugin hook review|approve|list|revoke`. The optional Library condition requires a previously adopted and enabled turn-end entry. Never create a shell command for a plugin subscription or request the operator's approval handle.

## Create a TypeScript plugin

Use `plugin draft create --title "Remove duplicate lines" --json` and the returned draft ID and revision. Pipe the following source to `"$RAMULUS_CLI_BIN" plugin draft checkpoint <draft> --base-revision 0 --file - --path dedupe.ts --json`. An Agent with read-only Host access cannot save drafts. No project file or GitHub account is needed.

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

Save a working first revision early so the user can try it on the card. Change `transform` and checkpoint the same draft when asked to refine it. The card uses synthetic sample data. Keep the user's trial text out of checkpoints, sample requests, prompts and logs. A user can keep an eligible draft directly on the card.

For a series of local saves on a Host advertising `draft-watch`, start `plugin draft watch <draft> --base-revision <n> --path plugin.tsx --path src/limit.ts --seconds 300 --json` with the actual package paths. Read `directory` from the first JSON line on stderr. Edit only those files inside this new private folder. Never point it at an existing project. Watch stderr for accepted revisions and use `check` to verify the build. Stop the watcher before submitting another checkpoint. If a save conflicts, preserve the folder and compare the saved revision. If the outcome is unknown, retrieve the original receipt. Do not publish the folder or remove unsaved work.

- Recover your own drafts with `plugin draft list --json`. Read the file map with `plugin draft revision <draft> --revision <n> --json` and add `--path <package-path>` for one file. Never send saved source, personal filenames or real sample results to a publisher.
- Use one named `.ts` or `.tsx` file or a directory with exactly one root `plugin.ts` or `plugin.tsx`. Count all files including locks and vendored dependencies. Allow at most 32 files, 256 KiB per file and 2 MiB in total. Include every source in the checkpoint. Use only bundled dependencies declared in `plugin.lock.json` with exact versions, licenses, entries and file digests. No package manager, install hook or network fetch runs during a build.
- Submit each meaningful revision with `plugin draft checkpoint <draft> --base-revision <n> --file dedupe.ts --json`. A checkpoint triggers a build and an interactive sample. Report actual stages only. Use `plugin check <draft> --revision <n> --json` to inspect the current status and last successful revision. Use `plugin draft history <draft> --json` to recover up to five recorded attempts after reconnecting. A retry at the same revision is a separate attempt. Older Hosts may only support `plugin check`. Resolve conflicts before saving again.
- Try a successful revision with `plugin preview <draft> --revision <n> --sample --json`. When this Host advertises `script`, try a named private action with `--action dedupe --input '"Atlas\nAtlas"'`. Inspect the run for the actual sample input, result or diagnostic. When invoking a private script as an Agent, stay within the advertised slots and approved change metadata. Operator-only reviews cannot be delegated. Its authoring source and compiled program stay private. Use the synthetic sample when permission is missing. Never read private files or invoke external services to populate it.
- Use `plugin draft cancel <draft> --revision <n>` to stop a pending build, `plugin draft retry <draft> --revision <n>` to retry and `plugin draft fork <draft> --revision <n> --title <title>` to preserve a conflicting revision as a separate draft. Copies have no installation or permissions.
- Request a human decision with `plugin propose <draft> --revision <n> --digest <previewDigest> --action dedupe --json`. Show the selected revision, scope and effects. Leave activation, extra access and publishing to the user.

For a successful text-only sample that meets the quick-keep rules, the operator may use `plugin keep <draft> --revision <n> --digest <previewDigest> --action dedupe --run <runId> --confirm`. For a reviewed package with one or more actions, `plugin install <draft> --revision <n> --digest <previewDigest> --action dedupe --confirm` rechecks the proposal, prepares the exact installation and activates it. The command returns the proposal and preparation command IDs. If activation or a later response is uncertain, recover the recorded receipt before retrying.
- Keep a failed revision for repair. The previous successful version remains available. Only use entry kinds supported by this Host. Never run generated source directly to work around a failed build.
- After exit code 6, use `"$RAMULUS_CLI_BIN" receipt get <commandId> --json` before retrying. Keep the original ID and payload.

## Qualified private scripts

Read [Private script capabilities](references/private-scripts.md) before building advanced TypeScript or TSX actions. It covers `view-uses`, `tsx-children`, optional steps, state migration, staged files and tests, model or Pi review, and GitHub drafts. Check the Host features first. Keep each action's permissions as narrow as its purpose.

Use `defineHost` only for an explicitly requested system tool on a capable Host. Explain that `host.full` gives all code in that version the system account’s access. The preview shows a declared sample. Only the local operator can trust this exact installation and separately permit a local Agent. Do not run the generated code yourself.

The operator can complete that decision from the CLI with `plugin host trust <installation> <action> --confirm`. Add one `--agent <agent-id>` per local Agent that should receive access. Use `--revoke --confirm` to remove the trust. The command rechecks the current generation, source digest and Host binding before it changes anything.

For a named check, use `defineOperation({id:"check", opRef:"ready", capability:"connector.call", sample:false})` and declare the same capability in `meta.uses`. Use `tool.invoke` for a registered program. Only an operator can configure a target or confirm a run. Do not substitute system access for a missing registration.

For streaming Host tools, yield strings for `stream:"text"` or array elements for `stream:"items"`. For a service, use `service:true`, `schema.object({})` input and no stream. Acquire exclusive resources only in the handler, honor `ctx.signal` and release them in `finally`. The local operator chooses the duration. A successful update preserves the original deadline. Never restart an interrupted service yourself.

Use the returned `next` arguments when available. For an authorized invocation, `plugin invoke … --wait` observes the original run for up to 30 seconds. Continue with `plugin inspect <runId>` if the result is pending. Never replay a command to fetch its result.

Leave source import and export, community commands, account selection, outbound requests and installation decisions to the operator. A local result does not imply that the user approved an additional step.
