#!/usr/bin/env bash
# Pack a GNOME Shell extension from extensions/<name>/extension into downloads/
# and point its catalog entry at the new zip (url + sha256).
# usage: tools/pack-extension.sh claude-meter
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SRC="$ROOT/extensions/$1/extension"
UUID=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["uuid"])' "$SRC/metadata.json")
ZIP="$ROOT/downloads/$UUID.shell-extension.zip"
mkdir -p "$ROOT/downloads"
gnome-extensions pack "$SRC" --force -o "$ROOT/downloads" >/dev/null
SUM=$(sha256sum "$ZIP" | cut -d' ' -f1)
python3 - "$ROOT/catalog.json" "$UUID" "$SUM" "$SRC/metadata.json" <<'PY'
import json, sys
cat, uuid, sha, meta = sys.argv[1:]
d = json.load(open(cat))
ver = json.load(open(meta)).get("version-name")
for a in d["apps"]:
    if a.get("type") == "extension" and a["package"] == uuid:
        a["downloads"] = {"all": {
            "url": f"https://raw.githubusercontent.com/StepWerks/goodos-apps/main/downloads/{uuid}.shell-extension.zip",
            "sha256": sha}}
        if ver:
            a["version"] = ver
        break
else:
    sys.exit(f"no catalog entry of type extension with package {uuid}")
open(cat, "w").write(json.dumps(d, indent=2, ensure_ascii=False) + "\n")
PY
echo "Packed $UUID ($SUM)"
