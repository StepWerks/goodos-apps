#!/usr/bin/env python3
"""Add or update a catalog entry from a .deb URL (or local path).

usage: add-app.py CATALOG.json DEB_URL [--arch amd64]
"""
import argparse
import hashlib
import json
import subprocess
import sys
import tempfile
import urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("catalog")
ap.add_argument("deb")
ap.add_argument("--arch", help="override the .deb's Architecture field")
args = ap.parse_args()

if not args.deb.startswith("https://"):
    sys.exit("The .deb URL must be https:// (a GitHub release asset).")

with tempfile.NamedTemporaryFile(suffix=".deb") as tmp:
    req = urllib.request.Request(args.deb, headers={"User-Agent": "GoodOS-AppCenter-tools"})
    with urllib.request.urlopen(req) as r:
        data = r.read()
    tmp.write(data)
    tmp.flush()

    def field(name):
        return subprocess.run(["dpkg-deb", "-f", tmp.name, name],
                              capture_output=True, text=True, check=True).stdout.strip()

    pkg, version, arch = field("Package"), field("Version"), args.arch or field("Architecture")
    desc = field("Description").splitlines()
    sha = hashlib.sha256(data).hexdigest()

with open(args.catalog) as f:
    cat = json.load(f)
apps = cat.setdefault("apps", [])
entry = next((a for a in apps if a.get("package") == pkg), None)
if entry is None:
    entry = {"id": pkg, "name": pkg, "summary": desc[0] if desc else "",
             "description": "", "developer": "", "homepage": "", "icon": "",
             "category": "Other", "package": pkg, "desktop_id": f"{pkg}.desktop"}
    apps.append(entry)
    print(f"Added {pkg}. Fill in name, summary, icon and the other text fields.")
else:
    print(f"Updated {pkg}.")
entry["version"] = version
entry.setdefault("downloads", {}).setdefault(arch, {}).update(url=args.deb, sha256=sha)

with open(args.catalog, "w") as f:
    json.dump(cat, f, indent=2)
    f.write("\n")
print(f"{pkg} {version} [{arch}] sha256={sha}")
