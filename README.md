# Container Corral

A [Herdr](https://herdr.dev) side panel that lists your Docker containers live, grouped by compose project, with a dashboard for each container: live charts, why it stopped, and its logs, errors, shell, processes, inspect, changes and compose config in tabs.

![The connectivity graph, a container's dashboard and the panel](preview.png)

- **Click a container for its dashboard**: a floating window with its state, health, uptime, image, ports and restart count, live CPU, memory and network charts, disk rates and PIDs, start/stop/restart/pause/unpause/rebuild/remove, the reason it stopped (exit code in words, out of memory) or what its failing health check printed, and tabs for **Logs**, **Errors** (only error and warning lines), **Shell**, **Processes**, **Inspect** (secrets masked), **Changes** (`docker diff`) and **Compose** (the service's config, secrets masked). Each tab runs in a real terminal under the header; tabs switch in place, and Shell keeps its own terminal so a session survives a look at the other tabs. Logs keeps following when the container stops, restarts or is recreated by compose; it waits and picks it up again. One window per container (open several), remembered where you drop it; **⤢** steps it through three sizes (usual, large, almost full); **✕** closes it and ends its terminals.
- Coloured dot per state (running / restarting / paused / exited / dead, red when unhealthy), uptime, CPU and memory, and published ports. Click a port to open it, on the remote host when the docker context points at one.
- Exited containers show what their code usually means (137 killed / out of memory, 139 segfault, …).
- Hover a row: **■/▶** stop/start, **↻** restart, **rm** (stopped containers; click twice) and **logs** (`docker logs -f` in a new Herdr tab). **⋯** opens the rest: **pause**, **rebuild** (**pull & recreate** for a service that uses an image; compose containers whose files are on this machine: `compose up -d --build --force-recreate --no-deps <service>` in a tab; click twice), **shell** (`docker exec -it`, bash if present), **inspect** and **copy** the name (shift-click: full ID). Hover a name for its image and short ID.
- Hover a project header: stop/start/restart the whole project (stop and restart: click twice), remove its stopped containers, follow its logs. **⋯** opens `up`, `pull`, `down` (click twice) and `folder`, which run compose with the project's own files in a new tab, when those files are on this machine.
- **graph** on a project header (or `g`) opens the project's connectivity graph: its services as boxes, drawn from the compose files, with a line from each service to the ones it `depends_on` (dashed where a service is only named in another's environment, as in a connection string). A service that six or more others use (a database, a log server) gets a coloured tag on each of its users and faint strands in place of a dozen lines; hover it to draw them. Boxes show the container's state and published ports, hovering one picks out its links, and clicking one opens its dashboard. It shows what the files declare, not live traffic, and is offered when the compose files are on this machine.
- Header: a **⚠ N** count of containers that need attention (unhealthy, restarting, dead, exited with an error; 137 only when it was out of memory); click it to show only those. An **all / running / ⚠** switch with the count of each, the docker context name, manual refresh.
- If docker misses a poll, the list stays with a note that it may be out of date; the error screen appears only when docker stays away.
- Filter box for name, image or project.
- Footer: disk used by images, volumes and build cache, **?** (the keys) and **prune** (`docker system prune -f`, click twice; volumes are kept).
- Notifications when containers exit on their own (batched when a stack goes down), keep crashing (a second exit within 10 minutes; then muted for 15) or turn unhealthy (again after a restart, too). Containers started with `--rm` are included. Stops you ask for, here or with `docker stop` / `compose down` elsewhere, aren't reported.
- Polls `docker ps -a` every 4 s. It pauses while the Herdr window is hidden, and stops completely while the panel itself is hidden. Uses the current docker context (`docker context use ...`); on a remote one, events and logs go by that host's clock, so it needn't match yours.

### Keys

With the panel focused: `/` filter, `↓`/`j` and `↑`/`k` move, `enter` the dashboard, `l` logs in a tab, `s` shell, `i` inspect, `g` the project's graph, `y` copy name (`Y` the ID), `x` stop (press twice) or start, `r` restart (press twice), `←`/`→` fold and unfold the group, `?` the list of keys, `esc` clear. The arrows also stop on project headers, where `enter` folds and `l` follows the project's logs. In the filter, `enter` or `↓` jumps to the list and `esc` clears it. Removing stays on the mouse.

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
