# Container Corral

A [Herdr](https://herdr.dev) side panel that lists your Docker containers live, grouped by compose project.

![The connectivity graph, a container's dashboard and the panel](preview.png)

- **Panel**: state, health, uptime, CPU, memory and clickable ports for every container, with a filter and an all / running / problems switch. Hover a container or project for stop, start, restart, logs, shell, rebuild and compose `up`/`pull`/`down`.
- **Dashboard**: click a container for a floating window with live charts, why it stopped, actions, and tabs for its logs, errors, shell, processes, inspect, changes and compose config.
- **Graph**: a compose project's services and how they depend on each other, drawn from its compose files.
- **Notifications** when a container exits on its own, keeps crashing or turns unhealthy.
- **Keyboard** driven when focused: press `?` in the panel for the keys.

It uses the current docker context, pauses while hidden, and makes no network requests of its own.

## Install

It's in the [Herdr mod gallery](https://herdr.dev/gallery/?type=mods). Paste this to Herdr's agent:

```
Read ~/.config/herdr-app/AGENTS.md, then add this mod: herdr.dev/mods/gcaton/container-corral
```

or copy the folder yourself:

```sh
git clone https://github.com/gcaton/container-corral
cp -r container-corral/mods/container-corral ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/container-corral
```

Herdr docks it on the right the first time it sees the folder. It's also in the command palette as **Docker containers**.

### Updating

Herdr doesn't update mods by itself: a mod is a copy of the files, and Herdr's agent never overwrites a mod that's already there (it would add a second one under a new name). To get a newer version:

```sh
cd container-corral && git pull   # or clone it again
./install.sh                      # copies the mod over yours and checks it
```

or ask Herdr's agent to *replace* your `container-corral` mod with the latest from this repo. Herdr reloads the panel at once; close any open dashboard windows (✕) and reopen them to get their new terminals. Watch this repo's releases on GitHub to hear about new versions; the mod itself never checks (it makes no network requests).

### Showing, hiding and removing it

Herdr has no on/off switch for mods: a mod is on while its folder is in `~/.config/herdr-app/mods/`, and your layout decides where it shows.

- **Hide or show the docked panel** with `layout.hide`, `layout.show` or `layout.toggle` and the panel's block id from your layout file (`~/.config/herdr-app/layouts/<layout>.json`, the block whose `"mod"` is `"container-corral"`), e.g. `herdr-app do layout.toggle '{"id":"<block id>"}'`. Herdr remembers the choice. A hidden panel runs no docker commands and sends no notifications; when it's shown again it starts fresh rather than reporting what happened meanwhile.
- **Open it as a pop-up** from the command palette: **Docker containers** (again closes it).
- **Remove it** by deleting `~/.config/herdr-app/mods/container-corral` and its block from the layout.

Needs `docker` with compose v2 on PATH. It uses whatever the current docker context is.

Tested on Linux with herdr-app 0.1.21. The shell, inspect and compose tabs run `sh` (inspect pipes into `$PAGER`, else `less`), so Windows isn't supported. macOS should work but hasn't been tried. Podman mostly works through its `docker` shim.

### What it runs

It runs `docker` commands (listing, stats, events, disk usage, and the actions you click), opens tabs running `docker logs`/`exec`/`inspect`/`compose`, and opens port URLs in your browser. A dashboard starts two terminals with Herdr's `hc`, one for its Shell tab and one for the others (named `corral-<hash>-<shell|view>-<script fingerprint>`, no Herdr tab of their own; after an update to the mod a window gets fresh ones and the old ones end) and keeps a heartbeat file in `~/.config/herdr-app/cache/container-corral/` while it's open; each terminal ends itself within about 20 s of the heartbeat stopping, so a window closed any way leaves nothing running. While a dashboard is open it runs `docker stats` for that container every 2 s; its last 60 samples are kept in memory until Herdr restarts. It reads the compose files named in your containers' labels to check they exist on this machine, and the dashboard's Compose tab shows a service's config through `docker compose config`, with secret-looking values masked. It makes no network requests of its own and sends nothing anywhere.

## Developing

```sh
./install.sh
```

This copies `mods/container-corral/` (its `.js` files and `mod.json`) to `~/.config/herdr-app/mods/container-corral` and runs `herdr-app check`. Re-run it after every edit: Herdr hot-reloads the copy, but it doesn't watch a symlinked folder.

Tests: `node --test 'tests/*.test.mjs'` (Node 22 or later). They run the mod's modules against stand-ins for Herdr's (and the dashboard's terminal scripts under `sh` against a fake `docker`), so also run `./install.sh` to check it in Herdr itself.

`RECIPE.md` describes the mod for an agent to rebuild it from scratch; keep it in step with the code, and retake `preview.png` when the look changes.

## Contributing

Commits follow [Conventional Commits](https://www.conventionalcommits.org/): `<type>(<scope>)!: <description>`, with types `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.

Enable the local check once per clone:

```sh
git config core.hooksPath .githooks
```

CI runs the same check (`scripts/check-commit-msg.sh`) on every push, and on PR titles.

## License

MIT, see [LICENSE](LICENSE).

Docker and the Docker logo are trademarks or registered trademarks of Docker, Inc. in the United States and/or other countries. This project is not affiliated with or endorsed by Docker, Inc.
