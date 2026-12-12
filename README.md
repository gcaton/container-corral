# herdr containers mod

A [Herdr](https://herdr.dev) side panel that lists Docker containers live, grouped by compose project.

- Coloured dot per state (running / restarting / paused / exited / dead), uptime and published ports.
- Hover a row: **■/▶** stop/start, **↻** restart, **logs** (`docker logs -f` in a new tab), **sh** (shell via `docker exec -it`, bash if present).
- Click a row to follow its logs; click a project header to collapse it.
- Header: `all` / `running` filter, manual refresh.
- Polls `docker ps -a` every 4 s, paused while the Herdr window is hidden.
- Uses the current docker context (`docker context use ...`).

## Install

```sh
./install.sh
```

This copies `main.js` and `mod.json` to `~/.config/herdr-app/mods/containers` and runs `herdr-app check`. Re-run it after every edit: Herdr hot-reloads the copy, but it doesn't watch a symlinked folder.

Herdr docks it on the right the first time it sees the folder. It's also in the command palette as **Docker containers**.
