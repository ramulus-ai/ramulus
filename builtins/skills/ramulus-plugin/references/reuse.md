# Project reuse and composition

Use this sequence when a plugin must fit an existing repository or Ramulus installation.

## Discover the host project

1. Read the nearest `AGENTS.md`, package README and package manifest. Then inspect the scripts and tests named by the task.
2. Search for an existing public entry point before adding code. Useful targets include `packages/core/src/index.ts`, `packages/client/src/index.ts`, Host application ports, CLI commands, provider adapters and existing plugin actions.
3. Prefer a typed public contract over a private file import. Confirm the input, output, error and permission semantics in the source and its tests.
4. Write down the smallest reusable seam in the draft description. Include the project path, contract name, synthetic example and expected failure behavior. Do not include credentials, private URLs, user data or full source files.

## Select a composition shape

- Use `defineAction` when the logic is deterministic and can run from declared input without project access.
- Use a project helper through a thin adapter when the project already exposes a stable pure function or schema. Keep the adapter in a separate file and validate its output with the plugin schema.
- Use `defineOperation` when the existing capability is a reviewed browser, connector, network or tool reference. The plugin declares the reference and sample, while the operator selects the live target.
- Use `defineHost` only when the user explicitly requests a local system integration. Keep the implementation small, bound time and output, honor `ctx.signal`, and document every capability in `meta.uses`.
- Use an existing installed plugin action through the typed Agent command only after reading its tool descriptor and generation. Pass the result through a declared schema. A successful result does not grant the next action's permission.

## Review the boundary

For every composed step, check the workspace, installation, generation, digest, action schema and effects. Keep data flow explicit. A plugin may reuse a project contract, but it cannot read hidden files, inherit a user's credentials, bypass Host authorization or silently widen a workspace. Keep action calls sequential unless each step is independently reviewed. If a step fails or its outcome is unknown, preserve the original receipt and inspect it before retrying.

## Example

A repository exposes a pure `summarizeChanges(files)` helper and a typed `ChangedFile` shape. A plugin can import a public SDK declaration or copy a tiny adapter that accepts `ChangedFile[]`, validates the result, and exports a `defineAction` with a string summary. It should not import a private database module or invoke the repository's shell scripts from an isolated action. If the summary must read the current workspace, expose that read through an existing Host capability or an explicitly trusted `defineHost` tool, then keep the action's output bounded and inspectable.
