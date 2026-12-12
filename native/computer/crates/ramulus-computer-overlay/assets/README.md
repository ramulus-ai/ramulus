# Embedded default cursor theme

`ramulus.adaptive.lottie` is the canonical source archive for Ramulus Computer's
built-in cursor. `ramulus.adaptive.cua-theme` is the bounded runtime artifact
compiled from that archive.

The privileged overlay embeds and decodes only the `.cua-theme` artifact. It
never parses dotLottie ZIP files or Lottie JSON at runtime. The artifact
contains bounded vector geometry, paints, transforms, and sampled animation
frames rather than a fixed-resolution pixel atlas. Skia rasterizes those
commands at the live display backing scale.

Regenerate the source archive from the Rust workspace:

```bash
python3 crates/ramulus-computer-overlay/assets/build_default_theme.py
```

The Python generator uses only the standard library and writes deterministic
ZIP metadata and entry ordering. A Rust test verifies that the source hash
inside the compiled artifact matches the checked-in `.lottie` bytes.

The source uses Ramulus neutral jade (`#2f6b55`) as a palette key and white for
outlines. At runtime, only the embedded default is recolored to the active
Ramulus theme accent (`daemon.configure` `accentRgb`) or stable session fill.
Installed custom themes retain their authored colors. The shared floating motion
is applied to the selected action animation. Delivery and target context is
painted by the host-owned session badge and is not part of theme artifacts.
