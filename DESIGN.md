# Ramulus product design

[简体中文](DESIGN.zh-CN.md) · [Architecture](ARCHITECTURE.md) · [Documentation](docs/en/index.md)

## Product intent

Connect external Agents natively, orchestrate them, and manage and use them in one place. [Product overview](docs/en/product/overview.md)

## Visual language and craft

Ramulus is a daily creative and engineering companion, not a cold control console. Its interface pairs a **generous-radius, approachable visual language** with **graceful composure and playful warmth** — soft without looking childish, calm without feeling sterile, and lively enough to make everyday work genuinely enjoyable.

### Generous concentric geometry

One shape language applies across Desktop, Tablet and Phone ([base.css](packages/workbench-ui/src/styles/base.css)):

- **Capsules for controls (`--radius-pill: 999px`)**: buttons, chips, pills, tags, segmented controls, switches, slider rails, scrollbar thumbs and single-line text fields.
- **True circles for compact targets (`--radius-round: 50%`)**: icon-only buttons, avatars, slider thumbs, switch knobs, status dots and compact marks.
- **Generous concentric containers (`outer = inner + inset`)**: nested surfaces wrap one another with matching curvature so corners feel optically continuous rather than pinched or boxy. For example, grouped list cards across Library, Plans, History, Settings and Browser pair `--radius-card: 22px` outer containers with `10px` padding and `--radius-nav: 12px` inner icon tiles; wizard choice cards pair `--radius-control: 16px` frames with `--radius-nav: 12px` icon badges.

| Role | Token | Radius | Surfaces |
| --- | --- | --- | --- |
| Inline marks | `--radius-mark` | `8px` | Inline code, code blocks, compact badges |
| Navigation & tiles | `--radius-nav` | `12px` | Sidebar rows, menu items, tabs, activity rows, list icon tiles |
| Compact containers | `--radius-control` | `16px` | Rail items, multi-line fields, wizard option cards, grouped toggle lists |
| Floating menus | `--radius-menu` | `18px` | Dropdowns, creation menus, popovers |
| Cards and bubbles | `--radius-card`, `--radius-message` | `22px` | List cards, matter clusters, notices, user message bubbles |
| Primary focal surfaces | `--radius-composer`, `--radius-dialog` | `28px` | Conversation composer dock, dialogs, guided wizards, sheets |

Responsive layouts adjust hit target size, padding and density for touch and small screens, **never** the shape roles. Capsules stay capsules and generous containers stay softly rounded at every viewport size.

### Six curated palettes and radial theme transition

- **Grounded, human palettes**: Six curated light and dark palettes — `neutral` (default crisp white & obsidian graphite), `ramulus` (celadon-ivory & deep botanical pine), `paper` (archival parchment & warm espresso), `rose` (camellia-ivory & velvety obsidian-plum), `iris` (mist-lavender & twilight indigo) and `slate` (Nordic steel & midnight slate) ([palettes.css](packages/workbench-ui/src/styles/palettes.css)). Every palette follows a strict OKLCH surface elevation ladder (`--inset < --sidebar < --surface <= --raised`), restrained tinted-neutral chromas and architectural hairline borders in Dark mode, one clear brand accent (`--brand-accent`, `--button`, `--focus`), and calibrated semantic hues (`--status-running`, `--status-attention`, `--status-accepted`, `--status-error`).
- **Appearance-matched swatch polarity**: Palette dots in the account popover and Settings reflect the active appearance — showing each palette's light-mode accent in Light mode and dark-mode accent in Dark mode — never inverted or static.
- **Full palette-adaptive coverage**: Every surface, including embedded Browser chrome, start page tiles, annotation popovers and capture HUDs, derives its colors from Workbench semantic tokens rather than hardcoded off-palette blues or platform defaults.
- **Custom Theme Studio (OKLCH generator, slot overrides & share codes)**: Beyond the six built-in palettes, users can author, save (up to 24), sync across devices, and share personal themes in Settings › Appearance ([custom-themes.ts](packages/workbench-ui/src/state/custom-themes.ts), [CustomThemeStudio.tsx](packages/workbench-ui/src/settings/CustomThemeStudio.tsx)). Each theme stores compact Light and Dark variants built from three perceptual OKLCH seeds (`base` tint, `accent`, `contrast` `0–100`) that procedurally derive all semantic tokens while guaranteeing monotonic elevation (`inset < sidebar < surface <= raised`) and WCAG AA/AAA readability, plus an optional collapsible `<Disclosure>` section for 7 per-slot overrides (`surface`, `sidebar`, `raised`, `text`, `border`, `accent`, `userMessage`) with live WCAG contrast auditing, one-click auto-fix, opposite-appearance synthesis, `ramulus-theme:v1:...` share codes, and zero-FOUC pre-first-paint boot restoration across Web, Mobile and Desktop.
- **Concentric radial View Transition**: Switching palette or appearance expands the new theme outward from the clicked control over `--motion-theme: 680ms` using `--ease-theme` ([theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)). During the radial snapshot (`[data-theme-transition="radial"]`), heavy `backdrop-filter` passes freeze to solid surfaces so GPU compositing never flickers or stalls mid-animation; under `prefers-reduced-motion`, theme switches apply instantaneously.

### Four-tier translucency and depth architecture

Appearance-aware device-local translucency preferences (0–100%, defaulting to **0% opaque in both Light and Dark modes** so lower-memory and GPU-constrained machines run with zero `backdrop-filter` or native vibrancy overhead until opted in) control in-app frosted surfaces through `--glass-surface` on Mobile, Web/H5 and Desktop. On windows with native vibrancy, raising the slider above `0%` also drives `--tl` for the window chrome so Light mode feels airy while Dark mode stays deep, smoked and restful without washing out chrome lighter than the reading stage. On platforms without native OS window translucency (Web/H5, Capacitor Mobile, Windows/Linux), an offline **Ambient Backdrop** system ([ambient-backdrop.ts](packages/workbench-ui/src/state/ambient-backdrop.ts), defaulting to palette-harmonized `"palette"` mist with curated `"aurora"`, `"dusk"`, `"botanical"`, `"linen"`, IndexedDB `"custom"` photo, and `"none"` solid presets) supplies a calm zero-GPU-readback luminous canvas behind Tier-1 chrome, Tier-2 stages and mobile surfaces whenever translucency is above `0%`, paired with recalibrated in-app Liquid Glass curves and floating headers over scrollable Mobile Hub, Conversation, Pet and Settings views. The four material tiers are defined in [base.css](packages/workbench-ui/src/styles/base.css):

| Tier | Surfaces | Tokens | Behavior |
| --- | --- | --- | --- |
| **Tier 1 · Window chrome** | App frame, destination rail, sidebars, titlebar | `--glass-chrome`, `--glass-sheen`, `--glass-divider`, `--chrome-glass`, `--chrome-well`, `--chrome-selection`, `--chrome-pill`, `--chrome-card`, `--chrome-accent-pill`, `--chrome-dot-ring` | One unified, continuous canvas across header, rail, sidebars and inspector (`--glass-rail-well: transparent`, separated only by a softly fading hairline). At the default `0%` translucency it renders as a crisp, zero-blur solid surface; when opted in (`> 0%`), it applies a perceptual ease-out (`--tl-curve = 2*tl - tl²`) tint over OS wallpaper (`100% - tlCurve * 54%` Light / `36%` Dark; e.g. ~72% Light palette veil at 30% and ~93% Dark smoked tint at 10%, tapering to a calm 46% Light / 64% Dark floor at 100% so colorful or animated windows behind Ramulus stay softly frosted without hue bleed). Interactive chrome surfaces (search wells, active selections, segmented thumbs, circular rail buttons, status-dot rings, sidebar/inspector cards) scale harmoniously through `--chrome-*` driven by `--chrome-glass` so controls never sit as opaque cutouts over translucent chrome, while collapsing cleanly to solid surfaces at 0% translucency or on opaque Web/H5 windows. On [macOS Desktop](apps/desktop/src/main/index.ts), native `"under-window"` vibrancy (`visualEffectState: "followWindow"`) stays off at the default `0%` (or under reduced transparency) and enables automatically whenever the user raises translucency above `0%`. |
| **Tier 2 · Reading stage** | Primary panes, threads, editors, Settings body, Pet/History/Plans/Spec/Library stages | `--stage-tl`, `--stage-tl-curve`, `--stage-opacity`, `--stage-fill`, `--stage-border`, `--stage-shadow`, `--stage-rim`, `--stage-scale`, `--glass-composer` | Floating reading sheets with generous rounded corners and whisper-light elevation. By default (`stageGlass: null`), `--stage-tl` follows the master translucency setting at a gentle ratio (`35%`, snapped to 5% stops: 100% solid at the default `0%`, or ~92% Light / ~97% Dark opaque when opted in at 30% / 10%) so prose, diffs and code keep calm contrast while softly breathing with the window; Settings › Appearance also supports an independent Light/Dark `stageGlass` override (`0–100%`, down to a 56% Light / 72% Dark native vibrancy floor, or `0%` pure solid paper) with a live diorama preview. When translucent, thread edge fades switch from opaque gradient bars to alpha `mask-image`, composer surfaces stay denser via `--glass-composer`, and xterm terminals anchor to solid `--surface`. On desktop and tablet tiers, `--stage-scale` (`75%–150%`, exposed in the Account menu and Settings › Appearance) independently scales stage typography and controls without moving outer chrome or sidebars. |
| **Tier 3 · Frosted slide-over sheets** | Tablet/compact nav sheets, hover-peek sidebars, Browser/Computer side drawers | `--glass-sheet`, `--glass-sheen-sheet`, `--glass-blur-sheet`, `--glass-highlight`, `--overlay-stage-lift` | Overlap-safe frosted glass (`100% - surfaceCurve * 14%` Light / `12%` Dark, ≥ 86%–88% opaque floor, gently lifted by `--overlay-stage-lift` when the stage is translucent) so dense sidebar lists sliding over translucent threads or editors never suffer double-layer text clash, gliding over a zero-blur tinted scrim (`--glass-veil-blur: none`). `backdrop-filter` activates strictly when sheets/peeks are open; dragging sheets collapse cleanly to opaque `--raised` while blur pauses. |
| **Tier 4 · Floating glass overlays** | Menus, popovers, toasts, jump pills, Browser/Computer/Graph HUDs, dialogs, Settings detail sheets, mobile topbar capsules & bottom dock | `--glass-pop`, `--glass-bnav`, `--glass-dialog`, `--glass-sheen-pop`, `--glass-blur`, `--glass-tip-blur`, `--glass-highlight`, `--glass-border`, `--overlay-stage-lift` | Tiered by content-overlap density with anti-ghosting opacity floors (and subtle `--overlay-stage-lift` compensation when the stage is translucent): dense dialogs/wizards/forms & Settings detail sheets keep porcelain clarity (`100% - surfaceCurve * 8%` Light / `7%` Dark, ≥ 92%–93% opaque), menus/trigger popovers/HUDs dissolve underlying stage prose cleanly (`-15%` Light / `-12%` Dark, ≥ 85%–88% opaque), and compact mobile floating nav capsules stay livelier (`-34%` Light / `-24%` Dark, ≥ 66%–76% opaque), paired with crisp top specular rims (`--glass-rim`). Blur kernels stay steady (`24px` / `24px` / `14px` on desktop, `18px` / `18px` / `12px` on mobile) so dragging translucency sliders adjusts tint and rim luster at 120fps without recompiling GPU blur kernels. Repeating rows, hidden elements, unblurred sticky footers and pan/zoom canvas children never allocate `backdrop-filter` or unblurred alpha bleed layers. |

At 0% translucency (both master and stage), under `prefers-reduced-transparency: reduce` (or the iOS `UIAccessibility.isReduceTransparencyEnabled` bridge `[data-native-reduced-transparency="true"]` for iOS 15–17.3 WKWebView), or during radial theme transitions (`[data-theme-transition="radial"]`), glass tokens and ambient backdrops collapse cleanly to solid opaque and reset `--glass-blur` / `--glass-blur-sheet` / `--glass-tip-blur` to `none` (zero `backdrop-filter` compositor passes); during shell splitter or OS window resize drags (`:root.is-shell-resizing`), floating `backdrop-filter` blurs pause while Tier-1 `--chrome-glass` and Tier-2 `--stage-fill` stay steady to prevent resize flashing; on mobile, occluded top/bottom bar blurs pause automatically while sheets, modals or Settings cover the viewport (keeping active blurs bounded); macOS Desktop enables native window vibrancy whenever either window chrome or stage translucency is above `0%`, and disables it (`setVibrancy(null)`) when both are `0%` or under reduced transparency.

### Typography, chrome details and motion tokens

- **Four-role typography & semantic type scale** ([base.css](packages/workbench-ui/src/styles/base.css), [typography.ts](packages/workbench-ui/src/state/typography.ts)):
  - **Four orthogonal font roles** with cross-platform CJK (`PingFang SC`, `Hiragino Sans GB`, `Microsoft YaHei`, `Noto Sans CJK SC`) and optional Nerd Font symbol fallbacks: `--font-sans` (UI chrome), `--font-prose` (long-form conversation, Spec, Markdown reading), `--font-mono` (inline code, code blocks, diffs, source editors), and `--font-terminal` (xterm.js and auth PTY).
  - **Hybrid font delivery**: native OS stacks by default (`0 KB` overhead), four lazy-loaded offline variable fonts (`Inter`, `Newsreader`, `JetBrains Mono`, `Fira Code` via `@fontsource-variable/*` + [font-loader.ts](packages/workbench-ui/src/state/font-loader.ts)), plus local system font enumeration (`queryLocalFonts()`, permitted strictly for the trusted main renderer in Desktop and opt-in on Chromium Web) and sanitized custom font-family input with live installation probing ([local-fonts.ts](packages/workbench-ui/src/state/local-fonts.ts)).
  - **Scalable semantic tokens & 4-tier weights**: every surface consumes `--text-micro` (`11px`) through `--text-display` (`24px`), `--text-body` (`var(--prose-size)`), `--text-code` (`var(--mono-size)`), and `--text-editor` (`var(--editor-font-size)`), all scaled smoothly by `--text-scale` (`compact 0.92` / `standard 1.0` / `comfortable 1.08` / `large 1.16` / `xlarge 1.25`) across Desktop, Tablet and Phone; font weights stay strictly within four canonical tiers (`--weight-regular` `400`, `--weight-medium` `500`, `--weight-semibold` `600`, `--weight-bold` `700`) so CJK and Latin faces never trigger blurry synthetic bolding.
  - **Graceful reading rhythm**: four reading measures (`narrow 680px` / `standard 780px` / `wide 980px` / `full 100%`), tunable prose & editor line heights (`--prose-leading`, `--editor-line-height`), proportional Markdown heading scale (`em`-relative to `--prose-size`), toggleable code ligatures (`data-code-ligatures`), device-local font smoothing (`data-font-smoothing`), balanced headings (`text-wrap: balance`), tidy paragraphs (`text-wrap: pretty`), tabular numerals (`.num`), rounded-cap stroke icons (`stroke-linecap: round; stroke-linejoin: round`) and clear conversation rhythm (user bubbles on the right, plain Agent prose on the left, bounded quiet activity rows).
  - **First-class Typography Studio & Onboarding**: dedicated Settings › Typography page ([TypographyPage.tsx](packages/workbench-ui/src/settings/TypographyPage.tsx), Tier-3 `.set-sheet` [FontPickerSheet.tsx](packages/workbench-ui/src/settings/FontPickerSheet.tsx)) with a live 3-scene preview studio (Threads & docs / Editor & Diff / Terminal & UI), 5 whole-experience style presets (`Balanced`, `Modern Studio`, `Editorial Reading`, `Engineering Dense`, `Large Comfort`), Host-synced vs device-local separation, and a dedicated **Typography & Reading** step in Onboarding ([Onboarding.tsx](packages/workbench-ui/src/onboarding/Onboarding.tsx)).
- **Unified chrome details**:
  - **Thin pill scrollbars**: Global `8px` pill scrollbars (`--scrollbar-thumb`, `--scrollbar-thumb-hover`) replace harsh OS scrollbars across all scrollable lists, editors and panes.
  - **Semantic focus glows**: Cushioned rings (`--focus-glow`, `--focus-glow-err`) provide clear keyboard focus feedback on inputs, input wraps, numeric steppers and interactive cards.
  - **Outline disclosures and selects (never filled black triangles)**: Every collapsible disclosure uses the shared `<Disclosure>` primitive ([Disclosure.tsx](packages/workbench-ui/src/ui/Disclosure.tsx) / `.rm-disc` in `pill`, `section` and `card` variants) or a rotating thin-stroke `<Icon name="chev" />`, never browser-default `<details>`/`<summary>` markers or filled Unicode triangles (`▸`, `▾`, `▶`, `▼`). Global `:where(summary)` resets suppress native markers everywhere, Markdown `<details>` in [rich.css](packages/workbench-ui/src/styles/rich.css) draw a theme-aware outline chevron, and any necessary `<select>` uses `select.input` or `.voice-select` with `appearance: none` and a dual-stroke outline chevron.
  - **Viewport-clamped overlays & touch craft**: Anchored popovers, menus and rail tooltips clamp inside real safe-area + keyboard insets so controls never clip off-screen. All `:hover` rules stay gated inside `@media (hover: hover) and (pointer: fine)` to eliminate sticky hover on touch, paired with a 4-tier `:active` tactile press scale (`--press-scale-icon` / `pill` / `card` / `row`), `≥ 44 × 44px` coarse-pointer hit targets, GPU-composited `BottomSheet`s (`transform: translateY`), and platform-matched soft-keyboard motion tokens (`--kb-duration`, `--kb-ease`) in [touch.css](packages/workbench-ui/src/styles/touch.css).
- **Calibrated motion tokens**:

| Token | Duration / Curve | Use |
| --- | --- | --- |
| `--motion-feedback` | `120ms` | Hover washes, active press scales, switches, focus rings |
| `--motion-surface` | `180ms` | Dialog rise, wizard step entry, panel/sheet settle |
| `--motion-overlay` | `220ms` | Modal veils, slide-over sheets |
| `--motion-theme` | `680ms` | Radial View Transition for palette and appearance changes |
| `--motion-activity` | `1100ms` | Subtle running-state pulse |
| `--ease-standard` / `--ease-theme` / `--ease-expo` / `--ease-spring` | Cubic-bezier curves | Standard settles, unhurried radial theme sweeps, smooth decelerations, playful micro-bounces |

- **Delight rooted in real state**: The Pet (`Ramulus`) turns live Host and Agent activity into an expressive companion with poised sprite motion and welcoming empty states. All non-essential motion degrades cleanly under `prefers-reduced-motion`.
- **Keep the identity pure**:
  - Do not sharpen generous corners into rigid enterprise boxes, flat tables or harsh grids.
  - Do not flatten the product into a cold, joyless gray shell, and do not import generic marketing-page clichés, loud gradients, neon glows, novelty display fonts, filler badges or restless loop animations.
  - Do not expose browser-default disclosure markers (`<details>`/`<summary>` black triangles), filled Unicode triangle glyphs (`▸`/`▾`/`▶`/`▼`), or unstyled OS `<select>` arrows; use `<Disclosure>` (`ui/Disclosure.tsx`), rotating outline `<Icon name="chev" />`, and `select.input` / `.voice-select` (enforced by [Disclosure.test.tsx](packages/workbench-ui/src/ui/Disclosure.test.tsx)).
  - Do not invent one-off radii, colors or timings outside the shared Workbench tokens.

## Interaction surfaces and guided flow grammar

Every user flow must choose the interaction surface that matches its cognitive weight. Never dump a multi-decision onboarding, scoping or pairing workflow into a raw stacked form, and never wrap a quick single-field rename in a multi-step wizard.

### Surface selection matrix

| Surface | Shared primitive / class | When to use | Production examples |
| --- | --- | --- | --- |
| **Guided multi-step wizard** | `.dlg.wiz` + [Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx) (`WizardRail`, `WizardHead`, `WizardStep`, `WizardOptionCard`, `WizardToggleList`, `WizardFacts`, `WizardDone`, `WizardFooter`) | Multi-decision setup, onboarding, scoping, device pairing/invitation, or scheduled automation creation where ordering decisions reduces error and cognitive load. | Pet creation (`PetCreateWizard.tsx`), Open folder / Add Workspace (`CreationDialogs.tsx`), Pair remote Host (`HostConnections.tsx`), Create device invitation (`HostConnections.tsx`), Create / edit scheduled automation (`plans-editor.tsx`). |
| **Focused creation or visual choice dialog** | `.dlg.wiz` + `WizardOptionGroup` / `WizardDone` | Choosing among concrete domain objects or modes (2–6 meaningful choices), guided file import, or creating a container whose immediate next step matters. | New project with direct "Add Workspace" completion (`CreationDialogs.tsx`), Move Workspace visual project radio-cards (`CreationDialogs.tsx`), Library MCP transport & Hook timing cards (`library.tsx`, `library-hooks.tsx`), Browser cookie/bookmark import (`BrowserDialogs.tsx`). |
| **Slide-over detail sheet** | `.set-sheet` | Inspecting and configuring rich entity properties in context without losing list scroll position or interrupting navigation. | Settings › Agents executor detail, Host device details. |
| **Compact single-field form dialog** | [form-dialog.tsx](packages/workbench-ui/src/ui/form-dialog.tsx) (`formDialog`) | Strictly **1–2 field atomic edits** where immediate keyboard-first entry and Enter-to-submit matter most. | Rename Project / Workspace / Agent / Terminal / File (`actions.tsx`, `Right.tsx`, `FileView.tsx`), New file / folder, Duplicate file, Create Browser profile (`BrowserDialogs.tsx`). |
| **Compact confirmation alert** | `.dlg.confirm` (`overlays.confirm`) | Concise destructive, irreversible, or privilege-escalating decisions (`440px` alert proportions). | Delete Project, Revoke / Forget Host, Full-permission confirmation, Hook execution approval, Discard pending receipt. |

### Guided wizard anatomy and rules

1. **Understated dialog eyebrow, clear step headline**: `.dlg.wiz` renders the dialog title in quiet `13px` secondary type so each step's `WizardHead` (`19px` semibold question + one-line subtitle) serves as the unmistakable focal point.
2. **Clickable progress rail**: `WizardRail` shows progress with `--brand-accent` segments and lets users jump directly back to any already-reached step without losing entered state.
3. **Visual choices over dropdowns and checkbox walls**:
   - Use `WizardOptionCard` (single-select `radio` with keyboard arrow navigation, or multi-select `check`) with a concentric icon tile, title, short description and live metadata whenever choosing between meaningful modes, Hosts, Workspaces, Projects or trigger timings.
   - Use `WizardToggleList` + `WizardToggleRow` (bordered switch rows) instead of stacked raw `<input type="checkbox">` lists for permissions, relay routing or activation toggles.
   - Group related secondary controls (such as executor/model/effort/permission or MCP transport fields) inside `WizardSection` instead of leaving loose ungrouped fields.
4. **Honest Host authority and recovery states**: Guided flows preserve Host transaction and idempotency guarantees. When a registration or pairing response is lost, the dialog switches to a calm pending-recovery view (`WizardFacts` + `Check original result` / `Recover` + explicit `Discard` confirmation) instead of silently re-sending or hiding the original command ID.
5. **Helpful next-step completion**: When creating a container that users act on immediately (a new Project or a newly registered Workspace), transition into `WizardDone` with a direct primary CTA ("Add Workspace" or "New Agent") rather than closing into a dead end.

### Interaction anti-patterns to avoid

- Do not use `formDialog` for multi-step setup, multi-Host workspace registration, device pairing, permission scoping or automation scheduling.
- Do not render naked `<select>` dropdowns for choosing among concrete domain objects or 2–6 mutually exclusive workflow modes when visual `WizardOptionCard`s or segmented `.seg` controls make every choice self-explanatory at a glance.
- Do not render walls of unstyled checkboxes where grouped switch rows (`WizardToggleList`) or checkable option cards belong.
- Conversely, do not inflate a quick 1-field rename or filename prompt into a multi-step wizard.

## Shell and destinations

The shared React Workbench ([packages/workbench-ui](packages/workbench-ui)) defines one shell: an optional fixed `54px` destination rail (`46px` items, configurable in Onboarding, Settings, Avatar menu and `⌘K` — including showing/hiding the rail entirely with a compact header destination switcher & topbar avatar fallback, plus choosing whether Pet, destinations and the guide button appear inside it), a destination sidebar, split panes with tabs, and a right sidebar. Never widen the destination rail to fit verbose wording or new locales — keep built-in rail labels concise (using `DestDef.railLabel` when the full destination name is too wide, while keeping the full name in tooltips, breadcrumbs, command palette and shortcuts), and let single-line CSS ellipsis truncate any locale or custom Pet name that still exceeds the fixed width.

| Destination | Module |
| --- | --- |
| Pet | [destinations/pet.tsx](packages/workbench-ui/src/destinations/pet.tsx) |
| Workbench | [workbench/index.tsx](packages/workbench-ui/src/workbench/index.tsx) |
| History | [destinations/history.tsx](packages/workbench-ui/src/destinations/history.tsx) |
| Plans | [destinations/plans.tsx](packages/workbench-ui/src/destinations/plans.tsx) |
| Spec | [destinations/spec.tsx](packages/workbench-ui/src/destinations/spec.tsx) |
| Library | [destinations/library.tsx](packages/workbench-ui/src/destinations/library.tsx) |
| Computer | [destinations/computer/index.tsx](packages/workbench-ui/src/destinations/computer/index.tsx) |

The default Pet is named Ramulus, the same as the product. Settings live under [settings/](packages/workbench-ui/src/settings), shell chrome under [shell/](packages/workbench-ui/src/shell), and shared controls and wizards under [ui/](packages/workbench-ui/src/ui).

## Clients

Desktop, Mobile and Web/H5 mount the same shared React Workbench. [Clients](docs/en/architecture/clients.md)

## Visual assets

- Workbench tokens, glass system and palettes: [packages/workbench-ui/src/styles/base.css](packages/workbench-ui/src/styles/base.css), [packages/workbench-ui/src/styles/palettes.css](packages/workbench-ui/src/styles/palettes.css)
- Shared guided wizard primitives: [packages/workbench-ui/src/ui/Wizard.tsx](packages/workbench-ui/src/ui/Wizard.tsx)
- Theme transition controller: [packages/workbench-ui/src/theme-transition.ts](packages/workbench-ui/src/theme-transition.ts)
- Brand art: [design/assets/brand](design/assets/brand)
- Agent and provider logos: [design/assets/agents](design/assets/agents), [design/assets/providers](design/assets/providers)
- File-type icons: [design/assets/file-icons](design/assets/file-icons)
