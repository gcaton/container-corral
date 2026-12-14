# Container Corral

A panel docked on the right that lists this machine's Docker containers live, grouped by compose project, and a dashboard for each container. Each row shows a coloured status dot, the service name, uptime or exit status, CPU and memory, and ports you can click; hover buttons stop, start, restart, rebuild, remove, follow logs or open a shell, and notifications report containers that crash, keep crashing or turn unhealthy. Clicking a container opens its dashboard: a floating window with live CPU, memory and network charts, why it stopped (exit code in words, out of memory) or what its failing health check said, and a real terminal with tabs for Logs, Errors, Shell, Processes, Inspect, Changes and Compose (secrets masked).

![Container Corral](preview.png)

## What you see

The panel is 320px wide on the `chrome` background, in four parts from top to bottom:

1. **Header**, 34px tall with a 1px `border` line below it. On the left: "Containers" (12.5px, semibold), then the docker context name in `working` (hidden when it is `default`; cut to fit). On the right: a three-way switch (11px, `muted`; the chosen one semibold in `foreground` on the `hover` background) reading "all N", "running N" and, when anything needs attention (or while it's chosen), "⚠ N" in `blocked`; then a "↻" refresh button. A button whose label is only the current mode doesn't say whether it describes or acts, so all three show.
   - Under the filter box, while a poll has failed but the list still shows: "Docker didn't answer: this list may be out of date" in `working` on a 12 % tint (tooltip: the error).
2. **Filter box**: an input 26px tall with 5px rounded corners, a 1px `border` and 11.5px text. Its placeholder reads "Filter by name, image or project  ( / )".
3. **List**, which scrolls and has 6px padding. Each compose project is a group; containers without a project go last, in a group called "standalone".
   - **Group header**, 11px semibold in `muted` (`foreground` on hover): "▾" or "▸", the project name, and "up/total" in `dim` on the right (tooltip "N of M running"). With the keyboard on it, the `hover` background.
   - **Row**, with 6px rounded corners and `hover` as its background on hover. The first line is an 8px dot, then the service name (12.5px; `foreground` when running, `muted` otherwise), then "cpu · mem" in `muted` on the right; its tooltip is the container name, image and short id. The second line is indented 16px, 11px in `muted` (`dim` is too faint at this size): docker's status in the dashboard's units ("Up About a minute (health: starting)" → "Up 1 min (starting)", "2 hours" → "2 h"; tooltip: docker's own text and the image), plus a hint for exit codes ("Exited (137) … · out of memory"), and the published ports on the right, in `accent` as in the dashboard, as `host→container` (ranges as `8000-8002→8000-8002`, UDP with a `/udp` suffix). Problem rows show their status in `blocked`.
4. **Footer**, 26px tall with a `border` line above it: "Images 9.9GB · Volumes 1.1GB · Cache 62GB" in `dim` (the tooltip adds what is reclaimable), a `?` button (the keys) and a `prune` button on the right. `?` opens a block above the footer listing what each key does.

Dot colours (theme status keys): running → `done`; restarting or paused → `working`; created → `idle`; exited → `dim`; dead → `blocked`. A healthcheck overrides running: unhealthy → `blocked`, starting → `working`.

**The dashboard** is a Herdr window (760×520 to start; ⤢ makes it large, then almost full, then back, keeping its top-right corner and so ⤢ itself in place), split into a 172px header (this mod) over a terminal. The header is on the `chrome` background with a 2px band across its top in the status colour, padded 12px, in four rows. Every colour is a theme key, so it follows the theme; tints are theme colours made translucent (`tint` appends an alpha to `#rrggbb`), never fixed colours:

1. The service (or container) name (14px, bold), "project · image" in `dim`, then on the right the status as a pill in the status colour (the dot colour, or `blocked` for "not found, waiting"): a 14 % tint background, a 35 % tint border, the dot and the text ("Up 3 h (healthy)", "Exited (137)") in that colour; then the actions, 6px apart and padded 10px left and right so they read as separate buttons, each tinted in its colour (12 % background, 30 % border, 24 % on hover: ▶ start in `done` when stopped (exited, created or dead); ▶ unpause in `done` when paused, since `docker start` refuses a paused container; ↻ restart in `working` and ■ stop in `blocked` when running (■ stop alone while restarting), with ⏸ pause in `working` between them; ⚒ rebuild or ⤓ pull & recreate in `accent` (asks first: "⚒ rebuild?" in `blocked`, a second click within 3 s runs it); `rm` when stopped (asks first; after removing, the window closes); "verb…" in `working` while one runs), ⤢ (its tooltip names the next size) and ✕.
2. Three charts side by side, "CPU 4 %", "MEM 220 MB / 537 MB" ("220 MB · no limit" when inspect's `HostConfig.Memory` is 0: docker stats then gives the host's memory as the limit, which says nothing) and "NET ↓ 10 kB/s   ↑ 200 B/s" (in `idle`; never scaled below 1 kB/s), each on a card tinted in its colour (6 % background, 16 % border, rounded 6px), its title in that colour and its value semibold in `foreground`: (while the container isn't running the header skips `docker stats`, which would answer zeros and flatten the charts: the values read "–", the bars keep their history, and it inspects every 2 s to catch a start) a 28px-tall strip (on a 7 % tint track) of up to 60 bars, 3px wide with a 1px gap, bottom-aligned, CPU in `working` and memory in `done`. Each chart's top is a quarter above its highest sample (CPU never below 5 %), so changes show and a steady value doesn't fill it; a dim "peak 20 MB" / "peak 4 %" (11px) after the value gives the highest sample shown. Memory's limit is in the value text.
3. Ports (links in `accent`), "restarts N", "disk r 0 B/s w 1.0 kB/s" (tooltip: the totals since it started), "pids N", 11px in `dim`. Rates come from `docker stats`' NetIO/BlockIO totals over the last 20 s of samples (`ioRates`), not the last two: docker rounds them to about 3 figures, so 2 s deltas are mostly 0 with spikes; a counter that went down (a restart) shows "–". The network chart's bars are the same windowed rate at each sample. The row starts with a problem line when there is one (`problemLine`), in `blocked` (or `dim` for a clean exit) on a 12 % tint of that colour with a 2px left bar in it, cut to fit, its tooltip the whole text: why a stopped container stopped ("Exited 137: out of memory (OOM killed) · 3 min ago": the exit code's usual meaning, OOM from `State.OOMKilled`, docker's `State.Error`, and when), a restart loop ("Restarting, 4 restarts so far; last exit 1: error"), "Created, never started", or for an unhealthy container "Health check failing (3 in a row): <last line of the last failing check's output>" with the whole output in the tooltip. Secret-looking values are masked as in Inspect.
4. The tabs Logs · Errors · Shell · Processes · Inspect · Changes · Compose (11.5px; Compose only for a container with compose labels); the active one is semibold in `accent` with a 2px `accent` underline and a 10 % accent tint; the row sits on a `border` line that ends the header.

## How it behaves

- **Live data.** The list refreshes every 4 s and stats every 10 s. One failed poll (a timeout, a busy daemon) keeps the list with the stale note; the error screen ("Docker isn't reachable") takes over after 3 failures in a row, or at once when no list has loaded yet. Disk use refreshes every 60 s. All polling pauses while the Herdr window is hidden (exits from that gap are reported when it returns) and stops while the panel's layout block is hidden (nothing is reported for that time; the panel starts fresh when shown).
- **Clicking a row** (or `enter`) opens that container's dashboard; reopening one already open brings it back to Logs.
- **The dashboard**:
  - samples `docker stats` every 2 s and `docker inspect` every 6 s (and after an action, and while the container is missing). Samples survive a tab switch and reopening (until Herdr restarts).
  - follows the container by name, so it carries on when compose recreates the container with a new id.
  - every tab but Shell runs in one terminal per window, which switches in place (no flash); leaving a tab ends what it ran, and coming back starts it afresh (Logs and Errors reprint their last lines). Shell has its own terminal, kept while the window is open, so a session survives a look at other tabs (switching to or from it rebuilds the window):
    - Logs: `docker logs -f --tail 300`. When the container stops, prints a dim "— container stopped, waiting for it to start —", waits for one with that name to run, then follows again from when it stopped, with nothing repeated. Output (`2>&1`) goes through `wrap`: awk under `LC_ALL=C` that breaks each line one column short of the terminal's width and starts each continuation with a dim "↳ ", so a long entry reads as one block. It skips colour codes (never split) and UTF-8 continuation bytes when counting, and expands tabs. The width comes from `stty size </dev/tty` written to `<hash>.cols` beside the heartbeat at the start and every second (re-read per line). When that width changes, the poller ends `docker logs` (started as `sh -c 'echo $$ > <hash>.pid; exec docker logs …'` so its pid is known and Ctrl-C still reaches it) and leaves `<hash>.resized`; the loop then clears the screen and prints the tail again at the new width, since lines already printed can't be wrapped again. This matters at once: Herdr starts the terminal at a default 200 columns and sizes it to the window a moment later, and again after ⤢; `CORRAL_COLS` fixes it (tests; not `COLUMNS`, which bash sets itself and may be stale); unknown, lines pass unchanged.
    - Errors: the Logs loop with `--tail 2000`, `2>&1` piped through awk keeping lines with error/fail/fatal/panic/exception/traceback/critical (red) or warn (yellow), case ignored, `fflush()` per line, then through `wrap` like Logs; a dim line at the top says what it keeps.
    - Changes: `docker diff`: "N added, N changed, N deleted since it started from its image", then the first 200 as `+ path` (green), `~ path` (dim), `- path` (red); Enter refreshes, `l` then Enter shows the whole list in the pager.
    - Compose: reads the compose labels with `docker inspect -f`, checks every config file is here ("<file> isn't on this machine, …" otherwise), then `docker compose -p <p> --project-directory <dir> -f … --env-file … --profile '*' config <service>` in the pager. compose fills in variables, so values whose key names a password/secret/token/key/credential/private (`KEY: value` lines) are shown as ••••, together with the deeper-indented lines that follow such a key (a block scalar: a private key), and the Inspect masking applies to every line (the same awk, `MASK_AWK`).
    - Shell: bash if the image has it, else sh; when it exits (or the container isn't running) it waits for Enter to start another.
    - Processes: `docker top <name> -eo pid,user,%cpu,rss,etime,args --sort=-%cpu` every 2 s, reprinted as compact columns (PID, USER, CPU%, MEM in MB, TIME, COMMAND) under "N processes, busiest first. Updated HH:MM:SS", each line cut to the terminal's width, redrawn in place (cursor home, clear to end of each line, then below; cursor hidden) rather than cleared, so it doesn't flicker. Plain `docker top` where the host's `ps` doesn't take those options. While the container isn't running, a dim "container isn't running; its processes show when it starts" instead of docker's "is not running" error, until it starts.
    - Inspect: a summary from `docker inspect --format` (a Go template), tidied by awk: the name and short id, image, state and health, start and creation times, restarts and policy, command, workdir and user; then PORTS (each once: the IPv6 twin dropped), MOUNTS, NETWORKS, ENVIRONMENT (the template prints each variable with `{{json .}}`, so a value with line breaks stays on one line and awk decodes it; values of names matching PASS/SECRET/TOKEN/KEY/CREDENTIAL/PRIVATE shown as ••••, all their lines; other values keep their lines, indented; on every line, a value after password/passwd/pwd/secret/token/api_key/access_key `=`, as in connection strings, the argument after a flag whose name ends in one of those words or `pass` (`--requirepass x`, quoted or not), and the password in `scheme://user:password@` are shown as •••• too, case ignored), LABELS (compose's own folded into "+ N com.docker.compose.* labels") and HEALTH (status, failing streak, the last checks' exit codes, and "last failure:" with the last non-blank line of the last failing check's output, masked; the template prints each check as `@check <code> <json output>` for awk to fold, and reads Health with `index .State "Health"`: docker treats a missing key as an error), headings in bold and "(none)" for empty sections. Enter refreshes; `j` then Enter shows the full JSON in `$PAGER` (else `less`).
  - none of the terminals ends by itself, so the window never closes on its own. ✕ ends them and closes the window. Closed any other way (a layout switch closes every window), they end themselves within about 20 s.
- **Hovering a row** puts a few buttons where the stats were (more would squeeze the name out of a 320px panel):
  - running: ■ stop
  - paused: ▶ unpause
  - stopped: ▶ start, `rm`
  - always: ↻ restart, `logs` (a Herdr tab following them), and ⋯
- **⋯ on a row** opens a line of worded buttons under it (shut again by ⋯ or by leaving the row):
  - running: `pause`
  - compose containers whose files are on this machine: `rebuild` (`compose up -d --build --force-recreate --no-deps <service>`), or `pull & recreate` (`--pull always` instead of `--build`) when `compose --profile '*' config --format json` shows the service has no `build` (a service it doesn't list gets neither). It asks first, then runs in a tab like `up`, and its exit isn't reported.
  - running only: `shell` (a shell tab, bash if the image has it)
  - always: `inspect` (in a pager tab), `copy` (the name; shift-click copies the full ID; reads "copied ✓" for 1.5 s)

  While an action runs, a braille spinner replaces the dot and shows "verb…".
- **Hovering a project header** shows: ■/▶/↻ for the whole project (■ and ↻ ask first: "stop?", "restart?"); `rm` to remove its stopped containers; `logs` for `docker compose logs -f`; and ⋯. ⋯ opens a second row with `up` (`compose up -d`), `pull`, `down` and `folder` (a terminal tab in the project folder). That row only appears when the project's compose files exist on this machine; otherwise it reads "Compose files aren't on this machine". `up`, `pull` and `down` run in a tab that stays open with "Done."/"Failed" until Enter.
- **Clicking a project header** collapses or expands it. Collapsed groups are remembered, and filtering still shows matches inside collapsed groups.
- **An empty list** says why and offers the way out: "No running containers" with `show all`, "Nothing needs attention" with `show all`, "No matching containers" with `clear filter`.
- **Destructive buttons** (`rm`, project `rm`, project ■ and ↻, `rebuild`/`pull & recreate`, `down`, `prune`) ask first: the first click turns the label red with "?", and a second click within 3 s runs it. Moving the pointer away disarms it.
- **Ports**: TCP ports are links: http, or https for container port 443/8443. They open on localhost, or on the remote host when the docker context is `ssh://` or `tcp://`. Ports bound to a remote machine's loopback aren't links.
- **⚠ N** counts containers that are unhealthy, restarting or dead, or exited with a code other than 0 or 143 (137 only when Docker reported an out-of-memory kill). Clicking it shows only those; clicking again shows all.
- **Notifications** (Herdr's toast):
  - "X exited (code, hint)": unexpected exits, collected for 10 s (30 s at most) and grouped by project when several arrive together. Level is info for exit 0, warning otherwise.
  - "X keeps crashing": a second exit within 10 minutes, then that container is muted for 15 minutes.
  - "X is unhealthy": once per change to unhealthy; a `start` event begins a new run, so a restarted container that turns unhealthy again is reported again.

  Clicking a notification opens the logs. Stops the person asked for, from this panel or `docker stop`/`compose down` anywhere, aren't reported.
- **Keys** (with the panel focused; `focusable` lets `pane.go` move onto it):
  - `/` focuses the filter
  - `j`/`k` or ↓/↑ move the selection over rows and group headers (from nothing: the first row), scrolling it into view (`ScrollHandle.scroll_to_item`, which counts the scroll area's direct children: keep headers, ⋯ rows and rows as its children, not nested per group); the selected row shows its buttons
  - ← folds the group of the selection and moves to its header; → unfolds it; `enter` on a header toggles it and `l` follows the project's logs
  - `x` stops a running container on a second press within 3 s (the row reads "x again to stop" meanwhile), and starts or unpauses one at once; `r` restarts on a second press. Removing stays on the mouse.
  - `?` shows or hides the list of keys
  - `enter` opens the dashboard, `l` logs in a tab, `s` a shell, `i` inspect, `y` copies the name (shift: the ID)
  - `esc` hides the key list if it's open, else clears the selection and the filter

  In the filter, `enter` or ↓ jumps to the list and `esc` clears it.
- **Errors**: if docker can't be reached, the list shows "Docker isn't reachable" in `blocked` and the error text. "Permission denied" gets a hint about docker group membership.
- **Saved settings**: the mode and collapsed groups are kept in `localStorage`. Each dashboard's last 60 samples are kept in a module-level map.

## Built from

- The panel's view class in `mods/container-corral/main.js`; the dashboard in `dashboard.js`; helpers both use in `common.js`. Given `dashboard` in `props()`, `main.js`'s view becomes the dashboard header. `mod.json`: `place: right`, `size: 320`, `focusable: true`, and a palette entry "Docker containers" (`mod.open`).
- Imports:
  - `gpui-kit`: `View`, `div`
  - `gpui-base`: `v_flex`, `h_flex`, `InputState`, `Input`
  - `herdr`: `exec`, `theme`, `run`, `notify`, `window`, `checking`, `readTextFile`, `nextCommand`, `props`, and for the dashboard `hc`, `openOverlay`, `closeOverlay`, `appHome`
- Programs it runs (all `docker`, through `exec` with argument arrays):
  - `ps -a --no-trunc --format '{{json .}}'`
  - `stats --no-stream`
  - `system df`
  - `context show`, `context inspect`, `info --format '{{.SystemTime}}'`
  - `events --since --until --filter type=container`
  - `start|stop|restart|pause|unpause|rm <id>`
  - `compose -p <project> start|stop|restart|rm -f|logs`
  - `system prune -f`
  - `compose … --profile '*' config --format json`, once per project whose files are here, to see which services build
  - for an open dashboard: `stats --no-stream --format '{{json .}}' <name>`, `inspect <name>`, `start|stop|restart <name>`; in its tab terminals also `logs -f`, `exec -it`, `top -eo …`, `inspect --format <template>`, `diff`, `compose … --profile '*' config <service>`
- Tabs it opens with `run("tab.new", { name, argv | folder })`: logs, `exec -it … sh -c 'command -v bash && exec bash || exec sh'`, `inspect | $PAGER`, and compose `up -d`/`pull`/`down`. The compose commands pass `--project-directory`, every `-f` and `--env-file` taken from the containers' compose labels.
- The dashboard window: `openOverlay({ kind: "window", key: "corral:<name>" (or "corral:<name>#<n>" after a ⤢), width: 760, height: 520, layout: { type: "column", children: [ { type: "block", size: { px: 172 }, content: { mod: "container-corral", props: { dashboard: <name>, tab } } }, { type: "block", content: { terminal: <address> } } ] } })`. Switching between tabs other than Shell only rewrites the tab file (no window rebuild, so no flash); switching to or from Shell opens the same key again with the other terminal. ⤢ opens the window again at the next of 760×520, 0.7×0.75, 0.95×0.9 (a share of Herdr's window) with its top-right corner where it was, so ⤢ stays under the pointer (`anchoredAt`; moved only as far as it takes to stay on screen). The header learns where the window is from its root's `on_mouse_move` bounds (the pointer crosses it on the way to ⤢) and Herdr's size from `window.viewport_size()` in render. Herdr puts a keyed window back where that key last was, ignoring `at`, so a move opens it under a fresh key (`corral:<name>#<n>`, the generation module-level so tab switches use it) and closes the old window just before, after the terminal is ready (the header asking is in it); the size is a module-level variable, so every dashboard and tab switch uses it until Herdr restarts. Herdr windows can't be resized by dragging, and reopening with the same key does resize one.
- The tabs' terminals: `hc(["run", "--bg", "--json", "--no-parent", "--rm", "--name", "corral-<fnv1a-32 of the name, 8 hex>-<view|shell>-<first 4 hex of the fnv1a-32 of its script>", "--", "sh", "-c", <wrapper>, "sh", <heartbeat file>, <name>, <tab file (view only)>])`, found again with `hc(["ls", "--json"])` by name, ended with `hc(["kill", <address>])`. Starting one also ends that container's terminals of the same kind with another fingerprint (and, for the view, the per-tab terminals of earlier versions), so an update to the mod doesn't leave old scripts showing.
- The view terminal: one per window, for every tab but Shell. Each tab's script is a shell function; the main loop reads `<appHome()>/cache/container-corral/<hash>.tab` (written with `sh -c 'printf %s "$1" > "$2"'`; anything unknown means Logs), resets the terminal (`stty sane`, cursor shown, screen and scrollback cleared) and runs the tab in a subshell. A watcher compares the file every 0.2 s and on a change sends TERM to the process group: the tab's subshell and what it runs (`docker logs`, the pager) end; the main shell and both watchers catch TERM (`trap : TERM`, so their own children still get the default). The heartbeat watcher ends the group with TERM, then KILL a second later. Herdr can only swap a window's terminal by rebuilding the window, which flashes; Shell keeps its own terminal so a session survives a look at other tabs.
- The heartbeat: `<appHome()>/cache/container-corral/<hash>.alive`, created (`touch`) when a dashboard opens, refreshed (`touch -c`) every 3 s by its header, removed by ✕. Each wrapper starts a background loop that, every 3 s, runs `kill -TERM 0` (its whole process group) once the file is missing or more than 20 s old.
- It reads the compose files named in those labels, outside its own folder, only to check that they exist. It opens port URLs with `cx.open_url`. It makes no network requests of its own.

## Watch out

- `docker ps` joins labels with commas, and `com.docker.compose.project.config_files`/`depends_on` are comma lists themselves. When splitting, a piece without "=" continues the previous value. Containers of one project can record different `config_files` (started with different `-f`): check each distinct set for being here, not one per project.
- `exec` returns only after the process ends, so `docker events` can't be followed as a stream. Read past windows instead: `--since (last until − 30 s) --until (now − 2 s)`, and drop repeats by `timeNano:id:action`. An `--until` in the future blocks until that time arrives. Both are read by the daemon's clock: on a remote context measure its offset from ours once (`docker info --format '{{.SystemTime}}'`, at start and on manual refresh; under 1 s counts as none), add it to `--since`/`--until` and take it off event times. The Logs tab's `--since` after a stop is that daemon time too, not local `date`.
- Docker sends a stop's `die` before its `stop`. In each window note the `stop` events first, then handle the rest, or a requested stop after one earlier crash counts as a crash loop. A `stop` that arrives a window after a `die` that tripped the loop alert lifts the mute.
- The daemon keeps only about 250 events. After a gap over 60 s (window hidden, docker unreachable), compare the old and new container lists instead; after an outage that is the list from before it.
- `docker stop` on a process that ignores SIGTERM leaves exit 137. Docker sends `kill 15`, `kill 9`, `stop`, then `die`: treat a `die` within 15 s of a `stop` as requested.
- Docker's restart backoff resets after 10 s of uptime, so a slow crash loop exits only every half minute or so. Count exits over 10 minutes, not one.
- Interactive elements need stable ids (`row-<id>`, `stop-<id>`, `g-<project>` …). Buttons must call `cx.stop_propagation()`, or the row's click opens the dashboard as well.
- Don't call `setBadge`: Herdr owns the app badge. Don't use `cx.bind_keys`: its bindings apply to the whole app.
- Herdr keeps a hidden layout block's view and timers running but stops calling its `render()`. Treat "not rendered for 12 s, and still not after a `cx.notify()` from the timer" as hidden and skip polling (the first stale tick only asks for a render; the next one decides: a shown panel renders only when a poll ends, and a slow docker can take longer than 12 s), and keep calling `cx.notify()` from the timer so that being shown again triggers a render. While the window is hidden nothing renders either, so don't mistake that for the panel being hidden.
- Under `herdr-app check`, `checking()` is true: skip polling, `exec` and the `nextCommand` loop.
- Herdr passes `init()` no props: read a layout block's or window's props with `props()`.
- A window with a terminal block closes itself when that terminal ends, so the tab wrappers must never end on their own (a stopped container, an exited shell, a quit pager).
- Herdr rebuilds the header whenever the window is reopened (Shell switches, ⤢, a row click; and calls its `close`), so keep nothing in it that must survive: terminals are found by name, samples are in a module-level map (Herdr shares a module between copies), and `close` must not end anything. Not `localStorage`: views share it only when their mod and props match, and each tab has its own props.
- A terminal swapped out of a window keeps running; and a timed heartbeat that recreates the file would undo ✕, so only opening may create it.
- In a non-interactive `sh`, background jobs get `/dev/null` as stdin: run the shell in the foreground and the heartbeat watch in the background, not the other way round.
- `docker stats` answers zeros for a stopped container, which would flatten the charts: skip it unless the container is running.
- `docker stats` rounds NetIO/BlockIO to about 3 figures, so rates need a window (20 s), not two polls.
- In `docker inspect --format` and `docker events --format`, read keys that may be missing (`State.Health`) with `index`: docker treats a missing key as an error and prints nothing else.
- Every healthcheck adds three `exec_*` events per container, and the daemon keeps only its last 256 events in all, so on a host with healthchecks `docker events --since 24h` may reach back only a minute or two: too little for a per-container history.
- `hc run` has no option for environment variables: run `env VAR=value cmd` as the argv.
- `compose config` fills in variables, so its output shows secrets in plain text: mask before showing it.
- Built and tested on Linux with herdr-app 0.1.21; the tabs need `sh` (and `less` or `$PAGER`), so not Windows.
- It assumes `docker` (with compose v2) is on PATH; Podman's docker shim mostly works. It doesn't virtualise long lists.

## Done when

- With containers running, the panel lists them grouped by project with the right dot colours, and starting or stopping one in a terminal shows up within 4 s.
- Hovering a row shows ■/▶, ↻, `logs` and ⋯ with the name still readable; ■ stops the container, a spinner shows meanwhile, and no notification fires.
- `docker run --rm alpine sh -c 'sleep 2; exit 3'` produces "<container name> exited (3)".
- `docker run -d --restart always alpine sh -c 'sleep 1; exit 1'` produces one "keeps crashing" notification, not one per restart.
- `--health-cmd false --health-interval 2s` turns the dot red, raises ⚠ 1 and sends one "is unhealthy" notification.
- `-p 8000-8002:8000-8002` shows as `8000-8002→8000-8002`; clicking a port opens the browser.
- On a compose project whose files exist here, ⋯ → `up` opens a tab running `docker compose … up -d` that stays open until Enter.
- `/`, typing, `enter`, `j`/`k`, `enter` open the dashboard of the selected row; `l` opens its logs in a tab. With more rows than fit, `j` held down keeps the selection in view. `x` twice stops the selected container; `?` lists the keys.
- Stopping the docker daemon for a few seconds shows the stale note over the same list, not the error screen.
- A container without a memory limit reads "MEM 220 MB · no limit" in its dashboard.
- Clicking a running container opens its dashboard: the charts fill within 10 s, every tab shows its terminal, and the shell takes input.
- With Logs showing, `docker stop` then `docker start` keeps the window open, prints the waiting line, and resumes with nothing repeated; `compose up -d --force-recreate` does the same.
- `docker kill` on a container with its dashboard open shows "Exited 137: killed (SIGKILL, or a stop that timed out) · N s ago" in red, the charts keep their history.
- `--health-cmd 'echo nope; exit 1'` shows "Health check failing (N in a row): nope" in the header and "last failure: nope" in Inspect.
- An env var `DB_URL=postgres://app:pw@db/x` shows as `postgres://app:••••@db/x` in Inspect and Compose.
- ✕ closes the window, and `hc ls` then lists no `corral-*` terminals.
- `herdr-app check mods/container-corral` passes.
