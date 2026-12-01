#!/usr/bin/env bash
# Sign the Firefox extension with addons.mozilla.org (unlisted = private self-distribution)
# and drop the signed .xpi where the web UI serves it.
#
#   ./sign-extension.sh            sign the current version (bumps the patch version if it was already signed)
#
# Needs AMO API keys in ./.amo-keys:
#   AMO_JWT_ISSUER=user:12345678:123
#   AMO_JWT_SECRET=abcdef...
set -euo pipefail
cd "$(dirname "$0")"

[ -f .amo-keys ] || { echo "Missing .amo-keys (see the comment at the top of this script)"; exit 1; }
# shellcheck disable=SC1091
source .amo-keys
: "${AMO_JWT_ISSUER:?AMO_JWT_ISSUER not set in .amo-keys}" "${AMO_JWT_SECRET:?AMO_JWT_SECRET not set in .amo-keys}"

OUT=config/extension
mkdir -p "$OUT"
LAST=$(cat "$OUT/.last-signed-version" 2>/dev/null || true)
VER=$(python3 -c 'import json;print(json.load(open("extension/manifest.json"))["version"])')
if [ "$VER" = "$LAST" ]; then
  VER=$(python3 - <<'EOF'
import json
p = "extension/manifest.json"
m = json.load(open(p))
a, b, c = (m["version"].split(".") + ["0", "0"])[:3]
m["version"] = f"{a}.{b}.{int(c) + 1}"
open(p, "w").write(json.dumps(m, indent=2) + "\n")
print(m["version"])
EOF
)
  echo "Version $LAST was already signed; bumped to $VER"
fi

# Stage the extension with the shared stylesheet, exactly as the web UI packs it
STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
cp -r extension/. "$STAGE/src"
cp app/static/style.css "$STAGE/src/style.css"
mkdir "$STAGE/out"

echo "Signing gallery-get $VER (unlisted). Mozilla's automatic review usually takes a few minutes…"
docker run --rm -u "$(id -u):$(id -g)" -e HOME=/tmp \
  -e WEB_EXT_API_KEY="$AMO_JWT_ISSUER" -e WEB_EXT_API_SECRET="$AMO_JWT_SECRET" \
  -v "$STAGE:/work" -w /work node:20-alpine \
  npx -y web-ext@8 sign --channel=unlisted --source-dir src --artifacts-dir out --approval-timeout 1800000

XPI=$(ls "$STAGE"/out/*.xpi | head -1)
rm -f "$OUT"/*.xpi
cp "$XPI" "$OUT/gallery-get-$VER.xpi"
echo "$VER" > "$OUT/.last-signed-version"
echo "Done: $OUT/gallery-get-$VER.xpi — the web UI's Extension button now serves the signed build."
echo "Rebuild the container if the version shown in the web UI should update: docker compose up -d --build"
