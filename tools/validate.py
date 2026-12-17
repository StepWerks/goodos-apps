#!/usr/bin/env python3
"""Check catalog.json the way App Center reads it. With --download, also
fetch every .deb and confirm its sha256, package name and version.
Archives ("type": "tarball", e.g. JetBrains IDEs, ~1 GB each) are only
downloaded with --download-all.

usage: validate.py [catalog.json] [--download | --download-all]
"""
import hashlib
import json
import re
import subprocess
import sys
import tempfile
import urllib.request

args = [a for a in sys.argv[1:] if not a.startswith("--")]
download_all = "--download-all" in sys.argv
download = download_all or "--download" in sys.argv
path = args[0] if args else "catalog.json"
problems = []
CATEGORIES = ['Development', 'Graphics', 'Internet', 'Office', 'Audio & Video', 'Games', 'Education', 'Utilities', 'System', 'Agents', 'TopBar Apps', 'Other']

with open(path) as f:
    cat = json.load(f)
if not isinstance(cat.get("apps"), list):
    sys.exit("catalog: 'apps' must be a list")

ids, pkgs = set(), set()
for i, app in enumerate(cat["apps"]):
    where = app.get("id", f"apps[{i}]")
    def bad(msg):
        problems.append(f"{where}: {msg}")
    kind = app.get("type", "deb")
    if kind not in ("deb", "tarball", "apt", "snap", "flatpak", "binary", "extension"):
        bad(f"type must be deb, tarball, apt, snap, flatpak, binary or extension, not {kind!r}")
    required = ("id", "name", "summary", "package", "version")
    if kind not in ("apt", "snap", "flatpak"):
        required += ("downloads",)
    elif app.get("downloads"):
        bad(f"{kind} apps have no downloads")
    if kind == "binary":
        if not app.get("version_command"):
            bad("binary apps need 'version_command'")
        for p in app.get("remove_paths", []):
            if not p.startswith("~/") or "/../" in p or p.endswith("/..") or p.rstrip("/") == "~":
                bad(f"remove_paths must be inside the home folder ('~/...'): {p!r}")
    req = app.get("requires", [])
    if not isinstance(req, list) or not all(isinstance(r, str) and r for r in req):
        bad("requires must be a list of Ubuntu package names")
    for key in required:
        if not app.get(key):
            bad(f"missing '{key}'")
    if app.get("id") in ids:
        bad("duplicate id")
    if app.get("package") in pkgs:
        bad("duplicate package")
    ids.add(app.get("id")); pkgs.add(app.get("package"))
    if app.get("category") not in CATEGORIES:
        bad(f"category must be one of: {', '.join(CATEGORIES)}")
    for key in ("icon", "homepage"):
        if app.get(key) and not app[key].startswith("https://"):
            bad(f"'{key}' must be https://")
    # The icon must really be an image (a symlink in a GitHub repo serves as
    # a few bytes of text naming its target).
    if download and app.get("icon", "").startswith("https://"):
        try:
            head = urllib.request.urlopen(urllib.request.Request(
                app["icon"], headers={"User-Agent": "GoodOS-AppCenter/1.0"}), timeout=60).read(512)
            if not (head.lstrip().startswith(b"<") or head.startswith(b"\x89PNG")
                    or head.startswith(b"\xff\xd8") or head.startswith(b"\x00\x00\x01\x00")):
                bad(f"icon isn't an image: {head[:40]!r}")
        except OSError as e:
            bad(f"icon download failed: {e}")
    # Every file to check: each architecture's download, then its extra_debs.
    files = []
    for arch, dl in (app.get("downloads") or {}).items():
        files.append((arch, dl, app.get("package"), dl.get("version", app.get("version"))))
        extras = dl.get("extra_debs", [])
        if extras and kind != "deb":
            bad(f"[{arch}] only deb apps can have extra_debs")
        for x in extras:
            for key in ("package", "version"):
                if not x.get(key):
                    bad(f"[{arch}] extra_debs: missing '{key}'")
            files.append((f"{arch} {x.get('package')}", x, x.get("package"), x.get("version")))
    for arch, dl, want_pkg, want in files:
        url, sha = dl.get("url", ""), dl.get("sha256", "")
        if not url.startswith("https://"):
            bad(f"[{arch}] url must be https://")
        if not re.fullmatch(r"[0-9a-f]{64}", sha):
            bad(f"[{arch}] sha256 must be 64 lowercase hex characters")
        if download and url.startswith("https://") and (kind == "deb" or download_all):
            req = urllib.request.Request(url, headers={"User-Agent": "goodos-apps-validate"})
            try:
                data = urllib.request.urlopen(req, timeout=120).read()
            except OSError as e:
                bad(f"[{arch}] download failed: {e}"); continue
            if hashlib.sha256(data).hexdigest() != sha:
                bad(f"[{arch}] sha256 doesn't match the download")
            if kind != "deb":
                continue
            with tempfile.NamedTemporaryFile(suffix=".deb") as t:
                t.write(data); t.flush()
                def field(n):
                    return subprocess.run(["dpkg-deb", "-f", t.name, n],
                                          capture_output=True, text=True).stdout.strip()
                if field("Package") != want_pkg:
                    bad(f"[{arch}] .deb is package '{field('Package')}'")
                if field("Version") != want:
                    bad(f"[{arch}] .deb is version '{field('Version')}', catalog says '{want}'")

for p in problems:
    print(p)
print(f"{len(cat['apps'])} apps, {len(problems)} problems")
sys.exit(1 if problems else 0)
