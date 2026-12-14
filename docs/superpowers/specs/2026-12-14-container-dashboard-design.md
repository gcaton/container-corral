# Container dashboard

## Intent

Clicking a container in Container Corral opens a detailed view of what that
container is doing. It has live CPU and memory charts and the key facts at a
glance, plus tabs for logs, shell, processes and inspect, all in one floating
window. Today a click only opens a separate Herdr tab following its logs, and
shell or inspect each open a tab of their own.

The user's words: "basically just to open a detailed view of what the
container is doing".

## Goals

- One click on a container row opens its dashboard.
- The header shows the container at a glance:
  - name, compose project and service, image
  - state and health, uptime, restart count
  - published ports, as links like the panel's
  - start, stop and restart buttons
- CPU and memory sparklines covering the last couple of minutes, with current
  values. Network I/O, block I/O and PIDs as text.
- Tabs that switch a real terminal under the header:
  - **Logs** (the default)
  - **Shell**
  - **Processes**
  - **Inspect**
- Closing the window leaves nothing running behind it.

## Non-goals

- Metrics from before the window opened. History starts when it opens.
- Zoomable charts, axes or comparing containers.
- Editing a container's configuration.
- A dashboard for a whole compose project.

## Anti-goals (would make it a failure even if it works)

- Orphaned terminals piling up (`docker logs -f` or `docker exec` left running
  after windows close).
- The window closing by itself when its container stops or restarts.
- Docker polling while no dashboard is open, or any change to the panel's
  existing polling and hidden-panel pause.
- Breaking the panel's current actions, keys or notifications.

## Approaches considered

- **A. Floating window holding a layout: a mod block on top and a terminal
  block below (picked).** The terminal block shows a real terminal. Switching
  tabs reopens the window under the same key with a different terminal. Logs
  and shell are proper terminals with scrollback, colour and input.
  - Cost: the most code, plus terminal lifecycle management.
- **B. Everything drawn by the mod.** Logs are polled text, processes come from
  `docker top`, inspect is a summary, and shell still opens a Herdr tab.
  - Simpler and fully testable, but logs are not a live terminal (no colour,
    no interaction).
  - Rejected: live logs are the heart of "what the container is doing".
- **C. A Herdr tab with the mod as a pane and a terminal split beside it**
  (`tab.new {mod}` plus `pane.split`). Not taken: it clutters the tab bar, and
  a mod can't put a terminal it chose into a split as easily as into a window
  layout.

The user picked A.

## Proven by a throwaway spike (2026-12-14, herdr-app 0.1.21)

- `hc run --bg --json --no-parent --name <n> -- <argv>` starts a terminal with
  no tab and prints `{"address":"t25",…}`.
- `openOverlay({ kind: "window", key, width, height, layout: { type: "column",
  children: [ {type:"block", size:{px:N}, content:{mod, props}},
  {type:"block", content:{terminal:"t25"}} ] } })` shows the mod over a live
  terminal.
- Opening the same `key` again with another terminal swaps it in place. The
  window keeps its position.
- **The swapped-out terminal keeps running.**
- **The mod block is rebuilt on every swap,** so its in-memory state is lost.
- **The window closes itself when its terminal ends.**

## Design

### Opening

- In the panel, clicking a row (and Enter, from the keyboard) opens the
  dashboard for that container instead of a logs tab.
- The row's existing hover buttons stay as they are: logs, shell and inspect
  still open Herdr tabs. So does the `l` key.
- **A dashboard follows the container's name, not its id** (call made while
  writing this up). `compose up` and the panel's up/pull recreate a container
  with a new id but the same name (`project-service-1`), and the dashboard
  should carry on across that. Every docker command in the dashboard and its
  terminals uses the name, which docker accepts anywhere an id goes.
- There is one window per container, keyed `corral:<container name>`. Opening a
  container whose dashboard is already open brings that window back to the
  Logs tab (or leaves it as it is, the builder's call) rather than opening a
  second one. Several containers can have dashboards open at once.
- Window size is about 760×520; Herdr remembers where each key was dropped.
  No `keep`: dashboards don't come back after a restart.

### The window

- A column layout:
  - **Top: the header.** A `container-corral` mod block with props
    `{ dashboard: <container name>, tab: <tab name> }`. Its height fits the
    header (roughly 150 px).
  - **Bottom: the active tab's terminal.**
- The header block is what the user drags the window by. Its buttons stop
  propagation.
- `main.js` checks `props().dashboard` and renders the dashboard view instead
  of the panel. The dashboard code goes in its own module
  (`mods/container-corral/dashboard.js`), imported by `main.js`, so the panel
  file doesn't grow further.

### Header

- **Title line:** service (or name), the project, image, a state dot and
  "Up 3 h (healthy)", start/stop/restart buttons, and ✕.
- **Charts:** CPU % and memory sparklines drawn from plain `div` bars (there is
  no chart element). About 60 samples.
  - CPU scales to max(100 %, the highest sample seen), since several cores can
    go past 100 %.
  - Memory scales to the container's limit, else the highest sample seen.
  - Current values are shown beside each chart, e.g. "12 %", "210 MB / 512 MB".
- **Facts line:** ports (clickable, reusing the panel's port-link logic), the
  restart count, net I/O, block I/O and PIDs.
- **Tab strip:** Logs · Shell · Processes · Inspect. The active one is
  highlighted.

### Data

- While a dashboard is open it runs `docker stats --no-stream --format
  '{{json .}}' <name>` every 2 s, for that one container only. The panel's own
  10 s stats poll is unchanged.
- `docker inspect <name>` runs when the window opens and after start, stop and
  restart, to get the restart count, start time, limits, health and ports.
- **Sample history must survive the header being rebuilt on a tab switch.**
  Keep it outside the view instance:
  - preferred: a module-level `Map` keyed by container name, if the module is
    shared across copies (the builder verifies this);
  - otherwise: `shared()`/`setShared()` or `localStorage`.
- Polling stops when the window closes. While no container has the name (it
  was removed, or is being recreated), the header says "not found, waiting"
  and keeps polling. It picks up a recreated container by name.

### Tabs and terminals

Each tab runs in a terminal started with `hc run --bg --json --no-parent --name
corral-<short id>-<tab> -- …`. Terminals start lazily, the first time their tab
is shown, and stay alive while the window is open, so switching back keeps a
shell session and the logs' scrollback.

- **Logs:** a `sh -c` wrapper that never exits on its own. It runs `docker logs
  -f --tail 300 <name>`. When that returns (the container stopped), it prints a
  dim "— container stopped, waiting for it to start —" line, waits until the
  container is running again (polling `docker inspect -f '{{.State.Running}}'`
  every couple of seconds), then follows again with `--since` set to the time
  it stopped, so lines aren't repeated. If no container has the name (it was
  removed or is being recreated), it waits the same way until one appears.
  It exits only when the dashboard is gone (see the heartbeat below), so the
  window never closes on its own.
- **Shell:** the panel's existing bash-or-sh `docker exec -it` script, wrapped
  so that when the shell exits (or the container isn't running) it prints a
  line and waits for Enter before starting a new shell. It never ends the
  terminal by itself.
- **Processes:** a wrapper that loops `clear; docker top <name>; sleep 2`.
- **Inspect:** `docker inspect <name> | ${PAGER:-less}`. When the pager quits it
  offers to show it again on Enter rather than exiting.

Switching tabs calls `openOverlay` with the same key and the new tab's
terminal.

### Lifecycle and cleanup

- **✕ in the header:** kill the window's terminals (`hc kill`, then `hc rm`)
  and call `closeOverlay`.
- The view's `async close(cx)` hook also runs on every tab switch, because the
  block is rebuilt. It must not kill terminals then. It may only clean up when
  the window is really closing.
- **Safety net for windows closed some other way** (a layout switch, which
  closes every window, or Herdr quitting). The wrappers clean themselves up,
  without relying on the panel: its timers pause while it's hidden, and after
  a layout switch it may not be shown at all.
  - While a dashboard's header is alive, it touches a heartbeat file every
    3 s: `<appHome>/cache/container-corral/<window key>.alive`, via `exec`.
  - Every wrapper (logs, shell, processes, inspect) checks that file's age
    every few seconds alongside its main command. When the file is more than
    20 s old or missing, it kills its child and exits. A swap rebuilds the
    header within a second, so a tab switch never trips it.
  - ✕ removes the heartbeat file as well as killing the terminals.
  - So orphans live at most about 20 s, whatever state the panel is in.
  - There is no blanket "kill every `corral-*` terminal" sweep at start-up.
    Several Herdr screens can share one core, and a sweep there could kill
    another screen's live dashboard. Heartbeat age is the only signal.
- Every place that runs docker or hc goes through `exec` and reports failures
  with `notify`, as the panel does now.

### Tests and checks

- Unit tests (Node, stubs) for:
  - the dashboard view: header facts, chart scaling, tab switching calling
    `openOverlay` with the same key and the right terminal, lazy terminal
    start, ✕ cleanup;
  - `docker stats` and `docker inspect` parsing;
  - the heartbeat touch, and the wrapper scripts' stale-heartbeat exit (run
    the generated `sh` script against a fake `docker` on PATH);
  - the row click opening the dashboard instead of logs.
- The stubs need `openOverlay`, `closeOverlay`, `props`, `shared`/`setShared`,
  `appHome` and `hc` (a function of its own in `herdr`, or the `hc` CLI
  through `exec`, whichever the builder uses).
- `herdr-app check` on the mod.
- A real run on a demo container: open the dashboard, switch every tab, stop
  and start the container with Logs showing (the window must stay open), close
  it with ✕, and confirm with `hc ls` that no `corral-*` terminals are left.
  Then open one again and switch layouts. Within about 20 s, no `corral-*`
  terminals should be left. Also recreate the demo container with `compose up
  --force-recreate` while its dashboard is open: the window must stay open and
  keep following logs.

### Docs

Update README (features, keys, what it runs: `hc`), RECIPE.md, CLAUDE.md, and a
new `preview.png` taken with the dashboard open over demo containers.

## Left to the builder

- Exact sizes, colours and the sparkline bar width, following the panel's
  look (`theme()` keys).
- Whether reopening an already-open dashboard resets it to Logs.
- Where the sample history lives (see Data). Verify module sharing first.
- The exact heartbeat timings, keeping swaps safe and orphans short-lived.
- Whether a stopped container's dashboard shows a start button prominently.
