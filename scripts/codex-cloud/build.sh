#!/usr/bin/env bash
# Build a separate Cloud-only exec. Never modify the user's installed Codex.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
destination=${1:?Pass an absolute output path for t3-cloud-exec}
[[ $destination == /* && ! -e $destination ]] || { echo 'Choose a new absolute path.' >&2; exit 1; }
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
git clone --quiet --depth=1 --branch rust-v0.180.0 https://github.com/openai/codex.git "$root/codex"
cd "$root/codex"
[[ $(git rev-parse HEAD) == cc8ab2ea5654c15673ca3095fee461c88429a0c3 ]]
git apply --directory=codex-rs "$here/recovery.patch" "$here/test.patch"
cp "$here/recovery.rs" codex-rs/exec/src/t3_recovery.rs
# The release tag bumps the workspace version but leaves the local packages in
# Cargo.lock at 0.0.0. Keep all external revisions and checksums locked.
python3 - <<'PY'
from pathlib import Path
lock = Path("codex-rs/Cargo.lock")
lock.write_text(lock.read_text().replace('\nversion = "0.0.0"\n', '\nversion = "0.180.0"\n'))
PY
# Cargo resolves V8 for workspace metadata. The exec target does not link it.
export GITHUB_WORKSPACE=$PWD RUNNER_TEMP=$root
python3 .github/scripts/prebuilt_v8_source.py --metadata-only
cat "$root/v8-metadata.toml" >> .cargo/config.toml
cd codex-rs
export CARGO_PROFILE_DEV_DEBUG=0
cargo test --locked -p codex-exec --lib cloud_exec_only_replaces_output
cargo build --locked -p codex-exec --bin codex-exec
install -m 755 "${CARGO_TARGET_DIR:-target}/debug/codex-exec" "$destination"
