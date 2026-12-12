#!/usr/bin/env bash
# Linux x64 CI. Keep the scanner outside the source tree and verify before execution.
set -euo pipefail
if [[ $(git rev-parse --is-shallow-repository) != false ]]; then
  echo "History scan requires a full checkout" >&2
  exit 1
fi
scan_dir=$(mktemp -d)
trap 'rm -rf "$scan_dir"' EXIT
curl --fail --silent --show-error --location --max-time 90 --retry 2 \
  https://github.com/gitleaks/gitleaks/releases/download/v8.30.1/gitleaks_8.30.1_linux_x64.tar.gz \
  --output "$scan_dir/gitleaks.tgz"
echo "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb  $scan_dir/gitleaks.tgz" | sha256sum --check
tar -xzf "$scan_dir/gitleaks.tgz" -C "$scan_dir" gitleaks
# The root cannot record its own commit ID. Bind reviewed findings to its exact
# file contents before materializing normal, commit-specific fingerprints.
root=$(git rev-list --max-parents=0 --first-parent HEAD)
ignore="$scan_dir/.gitleaksignore"
cp .gitleaksignore "$ignore"
while IFS=: read -r marker path rule line; do
  [[ "$marker" == "# root-blob "* ]] || continue
  blob=$(git rev-parse --verify "$root:$path")
  if [[ "$marker" == "# root-blob $blob" ]]; then
    printf '%s:%s:%s:%s\n' "$root" "$path" "$rule" "$line" >> "$ignore"
  fi
done < .gitleaksignore
"$scan_dir/gitleaks" git --gitleaks-ignore-path "$ignore" --no-banner --redact=100 --log-opts=HEAD .
