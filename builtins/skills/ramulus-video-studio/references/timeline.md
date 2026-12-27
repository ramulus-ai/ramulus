# Editing one Studio revision

Use `"$RAMULUS_CLI_BIN" computer studio --input request.json --full --json` in the authorized workspace. The SDK accepts the same request with `client.studio(workspaceId, request)`. CLI JSON wraps the SDK result in `data`. Keep a private copy of the full input and original revision. Never build a replacement from a summary.

## Operator assignment

Only the local operator may name an Agent and set an edit scope. This example starts with revision 3. Wait for the actual analyzed revision and check its `agentEdit` before making changes. A delegated Agent must never submit this request.

```json
{
  "action": "analyze",
  "id": "vs-00000000-0000-4000-8000-000000000001",
  "version": 3,
  "agentId": "editor",
  "editScope": {"action":"save","areas":["zoom"],"clipIds":["intro"]}
}
```

An explicit scope allows one save or one render. Areas are `cuts`, `captions`, `zoom`, `masks`, `framing`, `audio`, `style`, `output` and `upgrade`. A clip list excludes project settings and effects touching other clips. Without an explicit scope, a delegated render covers cuts, captions, zoom and framing only. Instructions can narrow the assignment. They cannot expand it or authorize weaker protection.

## Two zooms with one timed cover

Assume the full read now returns version 4 with this single clip, cover, mix and output already in place. Only the two zooms are new. Replace the example IDs, version and timeline with the actual project data and choose a fresh operation ID. Copy every unrelated field. A missing field in a replacement can delete an edit.

```json
{
  "action": "save",
  "id": "vs-00000000-0000-4000-8000-000000000001",
  "version": 4,
  "operationId": "edit-42",
  "timeline": {
    "schemaVersion": 2,
    "fps": 30,
    "aspect": "source",
    "format": "mp4",
    "clips": [
      {"id":"intro","take":"take-1","startMs":0,"endMs":6000,"rate":1}
    ],
    "effects": [
      {
        "id":"z1","kind":"zoom","origin":"manual","style":"classic",
        "x":0.8,"y":0.2,"scale":2,
        "parts":[{"clipId":"intro","fromMs":0,"toMs":1800}]
      },
      {
        "id":"z2","kind":"zoom","origin":"manual","style":"loupe",
        "x":0.3,"y":0.6,"scale":1.5,
        "parts":[{"clipId":"intro","fromMs":3200,"toMs":5200}]
      },
      {
        "id":"private","kind":"cover","origin":"manual","extent":"range",
        "x":0.1,"y":0.1,"width":0.3,"height":0.2,
        "parts":[{"clipId":"intro","fromMs":1200,"toMs":3000}]
      }
    ],
    "mix":{"mode":"custom","primaryDb":-3,"systemDb":-6},
    "output":{"quality":"balanced","resolution":"1080p","gifSize":800}
  }
}
```

- Use stable, unique IDs of 1–100 ASCII letters, digits, hyphens or underscores. Use half-open intervals in milliseconds. Each clip uses its take's source clock. Output duration is (endMs − startMs) ÷ rate. Keep at least one output frame. Keep cuts outside speech. Use captions only for verified words.
- With `schemaVersion: 2`, supply the top-level `effects` array. Each part uses **source** milliseconds inside the referenced clip. Multiple parts must join exactly at adjacent clip boundaries in the same take. Never mix V2 with per-clip zoom or masks. Preserve origin, enabled state and locks. Do not move or change a locked item.
- Zooms cannot overlap. Choose classic, loupe or instant, with scale 1 through 6. Position and optional destination coordinates are fractions of source content. Keep prerequisites visible. Do not invent pointer activity. Apply suggestions only to their original version and only within the brief.
- A cover hides content. A highlight only draws attention. Keep each rectangle inside the unit square. A clip extent spans every referenced clip in full. Up to 32 masks can coincide. Check coverage at boundaries and after crop and zoom. Never remove, weaken or disable protection.
- Legacy timelines omit schemaVersion and effects. Their clip zoom times are relative output milliseconds. Convert a boundary with `clip.startMs + relativeMs * clip.rate`. Legacy masks cover the whole clip. Keep compatible edits in the original format. Require explicit upgrade authority and V2 support before conversion. Preserve history and never flatten multiple effects for an old Host.
- Preserve camera layout, backdrop, cursor and audio unless explicitly authorized. Use separate cursor styling only when the track and capability exist. Keep existing asset paths. Mix modes are legacy, equal and custom. Custom uses primaryDb and systemDb in −60 to +12 dB. Audio regions use the output clock. Preserve inactive format and mix settings.
- For an authorized export change the action to `render` before submission. Check `capabilities.output` for formats, resolutions, qualities, gifSizes and maxPixelsPerSecond. MP4 uses 30 or 60 fps, or 120 with fps120 support. GIF delivery is silent, looping, 12 fps and uses size 480 or 800. Keep the timeline fps. Never silently downgrade an unsupported format.

## Lost response

For the example save, query the same project, principal and original base version. For a render use the original render action. This read creates no output.

```json
{
  "action":"get",
  "id":"vs-00000000-0000-4000-8000-000000000001",
  "operation":{"action":"save","version":4,"operationId":"edit-42"}
}
```

Compare the full returned timeline and `data.edit` with the saved input. Expect baseVersion 4 and committed version 5. Check each change's target, ID, fields and before/after **output** ranges. Additions lack a before range. Deletions lack an after range. Stop if the original result is missing or mismatched. Never replay a write to discover its status.

For rendering, poll a fresh `get` without operation or version until settled. Verify the operation ID and `outputs.delivery.version` against the delivered revision (6 in this example). A save alone creates no delivery. Outside a delegation, a top-level `get.version` reads history and cannot be combined with operation lookup. Preserve conflicted drafts privately for operator review.
