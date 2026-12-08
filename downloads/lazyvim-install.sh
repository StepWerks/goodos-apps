#!/bin/sh
# GoodOS App Center installer for LazyVim (run as the user, no root).
# Installs Neovim into ~/.local and the LazyVim starter config into
# ~/.config/nvim (an existing config is moved aside, not deleted).
set -e
NVIM_VERSION=0.12.7

[ "$1" = install ] || { echo "usage: $0 install" >&2; exit 2; }
command -v git >/dev/null || { echo "LazyVim needs git" >&2; exit 1; }  # App Center installs it ("requires")

case "$(uname -m)" in
  x86_64) arch=x86_64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) echo "Unsupported CPU: $(uname -m)" >&2; exit 1 ;;
esac

share="$HOME/.local/share"
bin="$HOME/.local/bin"
mkdir -p "$share" "$bin"

# Neovim
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --retry 3 -o "$tmp/nvim.tar.gz" \
  "https://github.com/neovim/neovim/releases/download/v$NVIM_VERSION/nvim-linux-$arch.tar.gz"
tar -xzf "$tmp/nvim.tar.gz" -C "$tmp"
rm -rf "$share/goodos-nvim"
mv "$tmp/nvim-linux-$arch" "$share/goodos-nvim"
ln -sf "$share/goodos-nvim/bin/nvim" "$bin/nvim"

# LazyVim starter config
conf="${XDG_CONFIG_HOME:-$HOME/.config}/nvim"
if [ -e "$conf" ] && [ ! -f "$conf/lazyvim.json" ] && ! grep -qs LazyVim "$conf/lua/config/lazy.lua"; then
  mv "$conf" "$conf.bak.$(date +%Y%m%d%H%M%S)"
fi
if [ ! -e "$conf" ]; then
  git clone --depth 1 https://github.com/LazyVim/starter "$conf"
  rm -rf "$conf/.git"
fi

# Desktop launcher (Neovim in a terminal)
apps="$share/applications"
mkdir -p "$apps"
cat > "$apps/goodos-lazyvim.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=LazyVim
Comment=Neovim with the LazyVim setup
Exec=$bin/nvim %F
Terminal=true
Icon=nvim
Categories=Development;TextEditor;
MimeType=text/plain;
EOF

# Fetch plugins now so the first start is ready to use.
"$bin/nvim" --headless "+Lazy! sync" +qa >/dev/null 2>&1 || true
echo "LazyVim installed. Run 'nvim' in a terminal."
