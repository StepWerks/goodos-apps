# App Center catalog

App Center shows only the apps listed in `catalog.json`. You decide what goes in.
Publish the file in a GitHub repo. App Center reads it from the raw URL, by default:

    https://raw.githubusercontent.com/StepWerks/goodos-apps/main/catalog.json

To use a different URL, put it in `~/.config/goodos-appcenter/config.json`:
`{"catalog_url": "https://..."}`. Or set `GOODOS_APPCENTER_CATALOG`; it can be a
`file://` URL for testing.

## Entry format

```json
{
  "version": 1,
  "apps": [
    {
      "id": "hello",
      "name": "Hello",
      "summary": "One line shown on the card",
      "description": "Longer text for the details page.",
      "developer": "StepWerks",
      "homepage": "https://github.com/StepWerks/hello",
      "icon": "https://raw.githubusercontent.com/StepWerks/hello/main/icon.png",
      "category": "Utilities",
      "package": "hello",
      "desktop_id": "hello.desktop",
      "version": "1.0.0",
      "downloads": {
        "amd64": {
          "url": "https://github.com/StepWerks/hello/releases/download/v1.0.0/hello_1.0.0_amd64.deb",
          "sha256": "64 hex characters"
        }
      }
    }
  ]
}
```

- **Downloads:** each one is a `.deb`, normally a GitHub release asset, keyed by
  Debian architecture (`amd64`, `arm64`, or `all`). Machines with no matching
  key don't see the app.
- **Checks before installing:**
  - `sha256` is required. App Center won't install a download that doesn't match it.
  - The `.deb`'s own `Package` field must equal `package`.
- **Versions:** App Center compares `version` with the installed version to offer
  updates, so bump it with each release.
- **`category`:** one of Development, Graphics, Internet, Office, Audio & Video,
  Games, Education, Utilities, System, Agents, TopBar Apps, Other. App Center's Explore tab
  has a button for each category that has apps.
- **Per-architecture versions:** a download can carry its own `"version"`. Use it
  when builds differ by architecture; it overrides the app's `version` on that
  machine.
- **`desktop_id`:** lets the details page offer **Open**.
- **URLs:** they must be `https://`.

## Install types

Set `"type"` on an entry. It defaults to `deb`.

- **`deb`:** a `.deb` download, installed with apt. The examples above use this type.
- **`tarball`:** a `.tar.gz` archive, such as a JetBrains IDE. It is extracted to
  `/opt/goodos-apps/<package>`, and its launcher is written to
  `/usr/local/share/applications/goodos-<package>.desktop`. The launcher, icon and
  window class come from the archive's `product-info.json`. `version` is what App
  Center compares to offer updates.
- **`apt`:** a package from Ubuntu's own archive, such as LibreOffice. It has no
  `downloads`, `version` is informational, and updates arrive with system updates.
  `remove_packages` lists extra packages to remove along with it, e.g.
  `libreoffice-common`, which takes all of LibreOffice with it.
- **`snap`:** a snap from the Snap Store, such as Chromium. `package` is the snap
  name, and `"classic": true` installs it with `--classic`. It has no `downloads`,
  `version` is informational, and snapd keeps it updated. `desktop_id` is usually
  `<snap>_<app>.desktop`.
- **`flatpak`:** an app from Flathub, installed system-wide. `package` is the
  Flathub app ID, such as `com.spotify.Client`, and `desktop_id` is
  `<app ID>.desktop`. It has no `downloads` and `version` is informational;
  updates come with `flatpak update`.
- **`binary`:** a program that installs itself for the user, such as Claude Code.
  App Center downloads it, checks its `sha256`, and runs it with `install_args`
  from the download folder, as the user and without root.
  - `version_command` prints the installed version; App Center uses the first
    version-looking word.
  - `remove_paths` are deleted on removal. They must be `~/...`, inside the home
    folder.
  - `"self_updating": true` means App Center never offers updates, because the
    program updates itself.

- **`requires`** (any type, optional): Ubuntu packages the app needs, such as
  `["git"]`. App Center installs any that are missing before the app.
- **`extra_debs`** (`deb` only, optional, inside an architecture's download):
  more `.deb`s the app needs that Ubuntu's archive doesn't have, such as Docker
  Desktop's `docker-ce-cli`. Each has its own `package`, `version`, `url` and
  `sha256`, is checked like the main download, and is installed together with it.
  One already installed at that version or newer is skipped. `add-app.py` keeps
  them but doesn't update them.

## Adding a release

`tools/add-app.py` downloads a release's `.deb` and fills in `package`,
`version` and `sha256` for you:

    tools/add-app.py catalog.json https://github.com/.../hello_1.0.0_amd64.deb

It adds a new entry, or updates the one with the same package. Fill in the
text fields by hand, then commit and push.

## Checking the catalog

    tools/validate.py              # format checks only
    tools/validate.py --download       # also downloads every .deb and checks its sha256, package and version
    tools/validate.py --download-all   # ...and every tarball too (JetBrains: ~1 GB each)

GitHub Actions runs the full check on every push and pull request.

## GNOME Shell extensions (`"type": "extension"`)

For top-bar apps such as Claude Meter:

- **`package`:** the extension's UUID (e.g. `claude-meter@cbruno`). App Center
  checks the zip's `metadata.json` carries the same UUID.
- **Source:** keep it in `extensions/<name>/extension/`, then run
  `tools/pack-extension.sh <name>`. That packs `downloads/<uuid>.shell-extension.zip`
  and writes its `url`, `sha256` and `version` (from `version-name` in
  `metadata.json`) into the catalog entry. Bump `version-name` with each change.
- **Installing:** App Center installs it for the user with `gnome-extensions`
  (no password) and adds it to GNOME's enabled list. GoodOS loads it right away;
  without GoodOS it loads at the next login. Updating an already-loaded extension
  still needs a logout (GNOME Shell caches its code).
