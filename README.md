# Container Corral

A [Herdr](https://herdr.dev) side panel that lists your Docker containers live, grouped by compose project.

![Containers panel](preview.png)

- Coloured dot per state (running / restarting / paused / exited / dead, red when unhealthy), uptime, CPU and memory, and published ports. Click a port to open it, on the remote host when the docker context points at one.
- Exited containers show what their code usually means (137 killed / out of memory, 139 segfault, …).
- Hover a row: **■/▶** stop/start, **⏸** pause, **↻** restart, **rm** (click twice), **logs** (`docker logs -f` in a new tab), **sh** (shell via `docker exec -it`, bash if present), **i** inspect, **⧉** copy the name (shift-click: full ID).
- Hover a project header: stop/start/restart the whole project, remove its stopped containers, follow its logs. **⋯** opens `up`, `pull`, `down` (click twice) and `folder`, which run compose with the project's own files in a new tab, when those files are on this machine.
- Header: a **⚠ N** count of containers that need attention (unhealthy, restarting, dead, exited with an error; 137 only when it was out of memory); click it to show only those. `all` / `running` toggle, docker context name, manual refresh.
- Filter box for name, image or project.
- Footer: disk used by images, volumes and build cache, and **prune** (`docker system prune -f`, click twice; volumes are kept).
- Notifications when containers exit on their own (batched when a stack goes down), keep crashing (a second exit within 10 minutes; then muted for 15) or turn unhealthy. Containers started with `--rm` are included. Stops you ask for, here or with `docker stop` / `compose down` elsewhere, aren't reported.
- Polls `docker ps -a` every 4 s, paused while the Herdr window is hidden. Uses the current docker context (`docker context use ...`).

### Keys

With the panel focused: `/` filter, `↓`/`j` and `↑`/`k` move, `enter` logs, `s` shell, `i` inspect, `y` copy name (`Y` the ID), `esc` clear. In the filter, `enter` or `↓` jumps to the list and `esc` clears it. Stopping, restarting and removing stay on the mouse.

## Install

Ask Herdr's agent to add it (with this repo's link, or `herdr.dev/mods/gcaton/container-corral`), or copy the folder yourself:

```sh
git clone https://github.com/gcaton/container-corral
cp -r container-corral/mods/container-corral ~/.config/herdr-app/mods/
herdr-app check ~/.config/herdr-app/mods/container-corral
```

Herdr docks it on the right the first time it sees the folder. It's also in the command palette as **Docker containers**.

Needs `docker` with compose v2 on PATH. It uses whatever the current docker context is.

Tested on Linux with herdr-app 0.1.21. The shell, inspect and compose tabs run `sh` (inspect pipes into `$PAGER`, else `less`), so Windows isn't supported. macOS should work but hasn't been tried. Podman mostly works through its `docker` shim.

### What it runs

It runs `docker` commands (listing, stats, events, disk usage, and the actions you click), opens tabs running `docker logs`/`exec`/`inspect`/`compose`, and opens port URLs in your browser. It reads the compose files named in your containers' labels only to check they exist on this machine. It makes no network requests of its own and sends nothing anywhere.

## Developing

```sh
./install.sh
```

This copies `mods/container-corral/` to `~/.config/herdr-app/mods/container-corral` and runs `herdr-app check`. Re-run it after every edit: Herdr hot-reloads the copy, but it doesn't watch a symlinked folder.

Tests: `node --test 'tests/*.test.mjs'` (Node 22 or later). They run `main.js` against stand-ins for Herdr's modules, so also run `./install.sh` to check it in Herdr itself.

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
