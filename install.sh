#!/usr/bin/env bash
# Copies the mod (its .js files and mod.json) into Herdr's mods folder. Herdr hot-reloads it within a second.
# (A symlink loads at start but isn't watched, so edits wouldn't reload.)
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd)"
dest="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/container-corral"
[ -L "$dest" ] && rm "$dest"
mkdir -p "$dest"
cp "$src"/mods/container-corral/*.js "$src/mods/container-corral/mod.json" "$dest/"
herdr-app check "$dest"
