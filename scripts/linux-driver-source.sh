#!/usr/bin/env bash
# Run from the checkout root after the locked Linux build. Include only the
# driver and the exact Plasma crate, never a build directory or Cargo home.
set -euo pipefail
out=${1:?Expected output archive path}
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
driver="$stage/Ramulus-computer-source"
mkdir -p "$driver"
git ls-files -z -- native/computer/crates | tar -cf - --null -T - | tar -xf - -C "$driver"
cp native/computer/{Cargo.lock,Cargo.toml} "$driver/native/computer/"
node scripts/distribution-notices.mjs linux-source "$driver"
cp scripts/licenses/linux-driver-rebuild.txt "$driver/REBUILD.txt"

# A registry package's cache archive is the exact input to Cargo. Recheck
# against Cargo.lock and fail if an alternate registry layout lacks the archive.
cargo metadata --offline --locked --format-version 1 --manifest-path native/computer/Cargo.toml |
  node --input-type=module -e '
    import { createHash } from "node:crypto";
    import { readFileSync, writeFileSync } from "node:fs";
    import { basename, dirname, join } from "node:path";
    const name = "wayland-protocols-plasma";
    const version = "0.3.12";
    const entries = JSON.parse(readFileSync(0, "utf8")).packages.filter(p => p.name === name);
    if (entries.length !== 1 || entries[0].version !== version) throw Error("Review new Plasma source and license");
    const index = dirname(dirname(entries[0].manifest_path));
    const file = name + "-" + version + ".crate";
    const bytes = readFileSync(join(index, "../../cache", basename(index), file));
    const hash = createHash("sha256").update(bytes).digest("hex");
    const lock = readFileSync("native/computer/Cargo.lock","utf8").split("[[package]]").find(p => p.includes("name = \"" + name + "\""));
    if (!lock?.includes("checksum = \"" + hash + "\"")) throw Error("Plasma crate checksum mismatch");
    writeFileSync(join(process.argv[1], file), bytes);
    writeFileSync(join(process.argv[1], "SHA256SUMS"), hash + "  " + file + "\n");
  ' "$driver"
git rev-parse HEAD > "$driver/revision.txt"
tar -czf "$out" -C "$stage" Ramulus-computer-source
