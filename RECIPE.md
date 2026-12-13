# Container Corral

A panel docked on the right that lists this machine's Docker containers live, grouped by compose project. Each row shows a coloured status dot, the service name, uptime or exit status, CPU and memory, and published ports you can click. Hovering a row or project shows buttons to stop, start, restart, remove, follow logs or open a shell, and notifications report containers that crash, keep crashing or turn unhealthy.

![Container Corral](preview.png)

## What you see

The panel is 320px wide on the `chrome` background, in four parts from top to bottom:

1. **Header**, 34px tall with a 1px `border` line below it. On the left: "Containers" (12.5px, semibold), then "N running" (11px, `dim`). When anything needs attention, a "⚠ N" button follows in `blocked`. On the right: the docker context name in `working` (hidden when it is `default`), a mode button reading `all`, `running` or `problems` (11px, `muted`), and a "↻" refresh button.
2. **Filter box**: an input 26px tall with 5px rounded corners, a 1px `border` and 11.5px text. Its placeholder reads "Filter by name, image or project  ( / )".
3. **List**, which scrolls and has 6px padding. Each compose project is a group; containers without a project go last, in a group called "standalone".
   - **Group header**, 11px semibold in `muted` (`foreground` on hover): "▾" or "▸", the project name, and "up/total" in `dim` on the right.
   - **Row**, with 6px rounded corners and `hover` as its background on hover. The first line is an 8px dot, then the service name (12.5px; `foreground` when running, `muted` otherwise), then "cpu · mem" in `dim` on the right. The second line is indented 16px, 11px in `dim`: docker's status text, plus a hint for exit codes ("Exited (137) … · out of memory"), and the published ports on the right as `host→container` (ranges as `8000-8002→8000-8002`, UDP with a `/udp` suffix). Problem rows show their status in `blocked`.
4. **Footer**, 26px tall with a `border` line above it: "Images 9.9GB · Volumes 1.1GB · Cache 62GB" in `dim` (the tooltip adds what is reclaimable), and a `prune` button on the right.

Dot colours (theme status keys): running → `done`; restarting or paused → `working`; created → `idle`; exited → `dim`; dead → `blocked`. A healthcheck overrides running: unhealthy → `blocked`, starting → `working`.

## How it behaves

- **Live data.** The list refreshes every 4 s and stats every 10 s. Disk use refreshes every 60 s. All polling pauses while the Herdr window is hidden (exits from that gap are reported when it returns) and stops while the panel's layout block is hidden (nothing is reported for that time; the panel starts fresh when shown).
- **Clicking a row** follows its logs in a new tab (`docker logs -f --tail 300`).
- **Hovering a row** puts these buttons where the stats were:
  - running: ■ stop, ⏸ pause
  - paused: ▶ unpause
  - stopped: ▶ start, `rm`
  - always: ↻ restart, `logs`, `i` (inspect in a pager tab), ⧉ (copy the name; shift-click copies the full ID; shows ✓ for 1.5 s)
  - running only: `sh` (a shell tab, bash if the image has it)

  While an action runs, a braille spinner replaces the dot and shows "verb…".
- **Hovering a project header** shows: ■/▶/↻ for the whole project; `rm` to remove its stopped containers; `logs` for `docker compose logs -f`; and ⋯. ⋯ opens a second row with `up` (`compose up -d`), `pull`, `down` and `folder` (a terminal tab in the project folder). That row only appears when the project's compose files exist on this machine; otherwise it reads "Compose files aren't on this machine". `up`, `pull` and `down` run in a tab that stays open with "Done."/"Failed" until Enter.
- **Clicking a project header** collapses or expands it. Collapsed groups are remembered, and filtering still shows matches inside collapsed groups.
- **Destructive buttons** (`rm`, project `rm`, `down`, `prune`) ask first: the first click turns the label red with "?", and a second click within 3 s runs it. Moving the pointer away disarms it.
- **Ports**: TCP ports are links: http, or https for container port 443/8443. They open on localhost, or on the remote host when the docker context is `ssh://` or `tcp://`. Ports bound to a remote machine's loopback aren't links.
- **⚠ N** counts containers that are unhealthy, restarting or dead, or exited with a code other than 0 or 143 (137 only when Docker reported an out-of-memory kill). Clicking it shows only those; clicking again shows all. The mode button switches between all and running.
- **Notifications** (Herdr's toast):
  - "X exited (code, hint)": unexpected exits, collected for 10 s (30 s at most) and grouped by project when several arrive together. Level is info for exit 0, warning otherwise.
  - "X keeps crashing": a second exit within 10 minutes, then that container is muted for 15 minutes.
  - "X is unhealthy": once per change to unhealthy.

  Clicking a notification opens the logs. Stops the person asked for, from this panel or `docker stop`/`compose down` anywhere, aren't reported.
- **Keys** (with the panel focused; `focusable` lets `pane.go` move onto it):
  - `/` focuses the filter
  - `j`/`k` or ↓/↑ move the selection; the selected row shows its buttons
  - `enter` opens logs, `s` a shell, `i` inspect, `y` copies the name (shift: the ID)
  - `esc` clears the selection and the filter

  In the filter, `enter` or ↓ jumps to the list and `esc` clears it.
- **Errors**: if docker can't be reached, the list shows "Docker isn't reachable" in `blocked` and the error text. "Permission denied" gets a hint about docker group membership.
- **Saved settings**: the mode and collapsed groups are kept in `localStorage`.

## Built from

- One view class in `mods/container-corral/main.js`. `mod.json`: `place: right`, `size: 320`, `focusable: true`, and a palette entry "Docker containers" (`mod.open`).
- Imports:
  - `gpui-kit`: `View`, `div`
  - `gpui-base`: `v_flex`, `h_flex`, `InputState`, `Input`
  - `herdr`: `exec`, `theme`, `run`, `notify`, `window`, `checking`, `readTextFile`, `nextCommand`
- Programs it runs (all `docker`, through `exec` with argument arrays):
  - `ps -a --no-trunc --format '{{json .}}'`
  - `stats --no-stream`
  - `system df`
  - `context show`, `context inspect`
  - `events --since --until --filter type=container`
  - `start|stop|restart|pause|unpause|rm <id>`
  - `compose -p <project> start|stop|restart|rm -f|logs`
  - `system prune -f`
- Tabs it opens with `run("tab.new", { name, argv | folder })`: logs, `exec -it … sh -c 'command -v bash && exec bash || exec sh'`, `inspect | $PAGER`, and compose `up -d`/`pull`/`down`. The compose commands pass `--project-directory`, every `-f` and `--env-file` taken from the containers' compose labels.
- It reads the compose files named in those labels, outside its own folder, only to check that they exist. It opens port URLs with `cx.open_url`. It makes no network requests of its own.

## Watch out

- `docker ps` joins labels with commas, and `com.docker.compose.project.config_files`/`depends_on` are comma lists themselves. When splitting, a piece without "=" continues the previous value.
- `exec` returns only after the process ends, so `docker events` can't be followed as a stream. Read past windows instead: `--since (last until − 30 s) --until (now − 2 s)`, and drop repeats by `timeNano:id:action`. An `--until` in the future blocks until that time arrives.
- The daemon keeps only about 250 events. After a gap over 60 s (window hidden), compare the old and new container lists instead.
- `docker stop` on a process that ignores SIGTERM leaves exit 137. Docker sends `kill 15`, `kill 9`, `stop`, then `die`: treat a `die` within 15 s of a `stop` as requested.
- Docker's restart backoff resets after 10 s of uptime, so a slow crash loop exits only every half minute or so. Count exits over 10 minutes, not one.
- Interactive elements need stable ids (`row-<id>`, `stop-<id>`, `g-<project>` …). Buttons must call `cx.stop_propagation()`, or the row's click opens logs as well.
- Don't call `setBadge`: Herdr owns the app badge. Don't use `cx.bind_keys`: its bindings apply to the whole app.
- Herdr keeps a hidden layout block's view and timers running but stops calling its `render()`. Treat "not rendered for 12 s" as hidden and skip polling, and call `cx.notify()` from the timer so that being shown again triggers a render. While the window is hidden nothing renders either, so don't mistake that for the panel being hidden.
- Under `herdr-app check`, `checking()` is true: skip polling, `exec` and the `nextCommand` loop.
- Built and tested on Linux with herdr-app 0.1.21; the tabs need `sh` (and `less` or `$PAGER`), so not Windows.
- It assumes `docker` (with compose v2) is on PATH; Podman's docker shim mostly works. It doesn't virtualise long lists.

## Done when

- With containers running, the panel lists them grouped by project with the right dot colours, and starting or stopping one in a terminal shows up within 4 s.
- Hovering a row shows its buttons; ■ stops the container, a spinner shows meanwhile, and no notification fires.
- `docker run --rm alpine sh -c 'sleep 2; exit 3'` produces "<container name> exited (3)".
- `docker run -d --restart always alpine sh -c 'sleep 1; exit 1'` produces one "keeps crashing" notification, not one per restart.
- `--health-cmd false --health-interval 2s` turns the dot red, raises ⚠ 1 and sends one "is unhealthy" notification.
- `-p 8000-8002:8000-8002` shows as `8000-8002→8000-8002`; clicking a port opens the browser.
- On a compose project whose files exist here, ⋯ → `up` opens a tab running `docker compose … up -d` that stays open until Enter.
- `/`, typing, `enter`, `j`/`k`, `enter` open the logs of the selected row.
- `herdr-app check mods/container-corral` passes.
