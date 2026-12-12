# Workspace Inspection & Dispatch

## Locating & Listing
```sh
ramulus project list --json
ramulus workspace list --project <projectId> --json
ramulus workspace locate . --json
```

## Files, Changes & Diffs
```sh
ramulus workspace files <wsId> --path src --json
ramulus workspace changes <wsId> --json
ramulus workspace diff <wsId> --path src/app.ts --json
```

## Creating & Reconciling Workspaces (requires `workspace.register`)
- Attach existing directory: `ramulus workspace add /abs/path --project <projId> --json`
- Create empty / git-init directory: `ramulus workspace create /abs/dest --mode git-init --project <projId> --json`
- Clone repository: `ramulus workspace create /abs/dest --mode clone --url <url> --project <projId> --json`
- Recover an interrupted create/clone: `ramulus workspace reconcile <opId> --json`
