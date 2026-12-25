#!/usr/bin/env bash
# Run inside a disposable Mac VM, from a fresh GitHub Actions runner installation.
set -euo pipefail
umask 077

if [[ $# != 3 || ! $1 =~ ^[1-9][0-9]*$ || ! $2 =~ ^[a-f0-9]{40}$ ]]; then
  echo "Usage: bash run-maintainer-mac.sh RUN_ID DISPATCH_SHA TARGET" >&2
  exit 2
fi
case "$3" in
  ios) job=ios ;;
  runtime) job=macos ;;
  rust) job=rust-macos ;;
  desktop-arm64|desktop-x64) job=desktop ;;
  host-arm64|host-x64) job=host ;;
  *) echo "Unknown Mac target" >&2; exit 2 ;;
esac

if [[ $(uname -s) != Darwin || ! -x ./config.sh || ! -x ./run.sh || -e .runner || -e .credentials || -e _work ]]; then
  echo "Use a fresh runner installation in an isolated macOS VM." >&2
  exit 1
fi
if [[ $3 == *-arm64 && $(uname -m) != arm64 ]] ||
   [[ $3 == *-x64 && ( $(uname -m) != x86_64 || $(sysctl -in sysctl.proc_translated) == 1 ) ]]; then
  echo "Packaging requires a Mac matching the target architecture." >&2
  exit 1
fi

# Routing labels are public. Check the server-assigned identity before checkout,
# even if another workflow requests exactly the same label.
guard=$(mktemp -d)
trap 'rm -f "$guard/check.sh"; rmdir "$guard"' EXIT
cat > "$guard/check.sh" <<EOF
#!/usr/bin/env bash
set -eu
[[ \$GITHUB_REPOSITORY == ramulus-ai/ramulus &&
   \$GITHUB_EVENT_NAME == workflow_dispatch &&
   \$GITHUB_REF_PROTECTED == true &&
   \$GITHUB_RUN_ID == "$1" && \$GITHUB_RUN_ATTEMPT == 1 &&
   \$GITHUB_SHA == "$2" && \$GITHUB_JOB == "$job" ]] || {
  echo "Rejected a job outside the approved dispatch." >&2
  exit 1
}
EOF
chmod 700 "$guard/check.sh"
label="ramulus-mac-$1-$3"
# Keep the launching shell's credentials, release metadata and tool overrides out of both processes.
clean=(/usr/bin/env -i HOME="$HOME" PATH="$PATH" USER="$(id -un)" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8)
# Let config.sh prompt for its short-lived registration token outside the command line.
"${clean[@]}" ./config.sh --url https://github.com/ramulus-ai/ramulus --name "$label" \
  --ephemeral --no-default-labels --labels "$label" --work _work
"${clean[@]}" ACTIONS_RUNNER_HOOK_JOB_STARTED="$guard/check.sh" ./run.sh
