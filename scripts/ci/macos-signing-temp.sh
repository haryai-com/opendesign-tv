# Sourced only by Apple signing steps. electron-builder creates its temporary
# keychain under APP_BUILDER_TMP_DIR and stages the certificate under TMPDIR.
set -euo pipefail
if [[ "$RUNNER_ENVIRONMENT" != github-hosted || "$RUNNER_OS" != macOS || "$GITHUB_REF" != refs/heads/main ]]; then
  echo "::error::Refusing to sign outside main on a GitHub-hosted Mac."
  exit 1
fi
signing_dir=$(mktemp -d "$RUNNER_TEMP/opentv-signing.XXXXXXXX")
export APP_BUILDER_TMP_DIR="$signing_dir" TMPDIR="$signing_dir"
cleanup_signing_keychain() {
  local keychain
  while IFS= read -r -d '' keychain; do
    security delete-keychain "$keychain" || true
  done < <(find "$signing_dir" -type f \( -name '*.keychain' -o -name '*.keychain-db' \) -print0)
  rm -rf "$signing_dir"
}
trap cleanup_signing_keychain EXIT
