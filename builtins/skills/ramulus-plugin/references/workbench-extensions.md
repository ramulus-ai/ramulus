# Workbench extensions

On a Host advertising `workbench-extensions`, add literal fields to the entry's exported `meta`. Use any combination. Keep the draft private until the user chooses how to share it. Previewing and installing must not change preferences or create accounts.

- For a **tab**, add `tab: true` to an ordinary default TSX view. Keep the view's capabilities and propose its `open` action. The operator opens the tab in a workspace. Do not add shell navigation or a second renderer.
- For a **theme**, provide both appearances. Each uses six-digit hex colors and an optional contrast from 0 to 100. The Workbench derives the palette. Never inject stylesheets.
- For a **provider**, use `provider: { protocol: "openai", baseUrl: "https://models.example.com/v1", models: ["example-model"] }`. Replace placeholders with the user's intended public HTTPS service. Protocols are `openai`, `anthropic` and `gemini`. Omit `models` for discovery or supply up to 32 distinct IDs to filter discovered models. Keep keys, headers and tokens out of chat, source and samples. The operator checks the actual destination and adds an account in the Workbench. A separate review action needs `model.request`, Host support for `provider-reviews` and approval for the selected content. Native Agent accounts remain independent.

For a standalone theme or provider, author just `plugin.ts` with an empty capability list. The Host supplies a read-only sample and an `open` action. A complete theme looks like this

```ts
import type { Meta } from "ramulus";

export const meta = {
  title: "Forest", uses: [],
  theme: {
    light: { base: "#f4f8f4", accent: "#18765c", contrast: 55 },
    dark: { base: "#162822", accent: "#77dcb9", contrast: 55 }
  }
} satisfies Meta;
```
