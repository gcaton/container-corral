# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

Container Corral, a [Herdr](https://herdr.dev) mod (`container-corral`): a right-docked side panel listing Docker containers grouped by compose project, with stop/start/restart, logs and shell actions. The mod is `mods/container-corral/main.js` (the panel's view class), `dashboard.js` (the per-container dashboard window), `common.js` (helpers both use) and `mod.json` (dock placement, size, `focusable`, command-palette entry). No build step, no package manager; tests run main.js under Node against stubs.

Shared as a Herdr mod (herdr.dev/mods): the repo is laid out like Herdr's home (`mods/<name>/`), with `RECIPE.md` (a brief another agent rebuilds the mod from, sections fixed by Herdr's AGENTS.md: What you see, How it behaves, Built from, Watch out, Done when) and `preview.png` at the root, and the GitHub topic `herdr-mod`. Behaviour changes should update `RECIPE.md` and the README; look changes need a new `preview.png` (taken from a copy of the mod filtered to demo containers, so no real container names show).

## Commands

- `./install.sh` — copies `mods/container-corral/*.js` and `mod.json` into `${HERDR_APP_HOME:-~/.config/herdr-app}/mods/container-corral` and runs `herdr-app check` on it. Re-run after every edit; Herdr hot-reloads the copied folder but does not watch a symlink (the script removes one if present).
- `node --test 'tests/*.test.mjs'` — the tests (also run in CI). `tests/helpers.mjs` copies every module of the mod with its `gpui-kit`/`gpui-base`/`herdr` imports pointed at `tests/stub.mjs` (`loadModule("dashboard.js")` imports another file; `makeDashboard(props)` builds a header; props reach views only through the stubbed `props()`, as in Herdr), whose elements record text, tooltips and click handlers by id; `makeView()` gives a view, a fake `cx`, `settle()` for spawned work, `fire()` for timers, `render()`, `click(id)` and `key(k)`. Add a test with every behaviour change.
- `herdr-app check <dir>` — validates the mod in Herdr's real runtime; the tests can't catch a wrong element method or API name, this can. Inside `init`, `checking()` returns true during a check, so the mod skips polling/exec then.
- `git config core.hooksPath .githooks` — enables the local commit-msg hook.
- `scripts/check-commit-msg.sh <file>` (or message on stdin) — the Conventional Commits check used by the hook and by CI (every pushed commit and PR titles).

## Runtime / API

- `mods/container-corral/main.js` is an ES module run by Herdr's GPUI-based JS runtime, not Node or a browser. Imports come from `gpui-kit` (`View`, `div`), `gpui-base` (`v_flex`, `h_flex`, `InputState`, `Input`) and `herdr` (`exec`, `theme`, `run`, `notify`, `window`, `checking`, `readTextFile`, `nextCommand`, `props`; the dashboard also `hc`, `openOverlay`, `closeOverlay`, `appHome`). Herdr passes `init()` no props: use `props()`.
- `gpui-kit.d.ts` and `jsconfig.json` at the repo root are written by Herdr (gitignored) and describe that API — consult `gpui-kit.d.ts` for available element methods and `herdr` functions rather than guessing. `strictNullChecks` is off intentionally because view state is assigned in `init`, not a constructor.
- View lifecycle: `init(props, cx)` sets state; `render(cx)` builds the element tree with a chained builder API (`.child`, `.when`, `.hover`, `.on_click`, …); mutate fields then call `cx.notify()` to re-render; async work goes through `cx.spawn(async (cx) => …)`; timers via `cx.timer.every`.
- Interactive elements need a stable `.id(...)` (rows/buttons use container-id-based ids).
- Colors come from `theme()` status keys (`done`, `working`, `idle`, `dim`, `blocked`, `unknown`, plus `muted`, `hover`, `chrome`, `border`, `foreground`); `STATE_COLOR` maps docker `State` to these.

## Architecture notes

- Data: polls `docker ps -a --no-trunc --format '{{json .}}'` every 4 s. Every timer goes through `active(cx)`: off while the window is hidden, and off while the panel's layout block is hidden. Herdr keeps a hidden block's view and timers alive but stops calling `render()`, so `renderedAt` older than `HIDDEN_MS` means hidden; the timer's `cx.notify()` makes a re-shown panel render and resume, skipping (not reporting) what happened meanwhile. Measured: 0 docker calls while hidden. and parses one JSON object per line. Compose grouping comes from the `com.docker.compose.project`/`.service` labels; containers without a project go into a sentinel `NO_PROJECT` group sorted last and shown as "standalone".
- `this.loading` guards against overlapping refreshes: a timer poll skips while one is in flight; `refresh(cx, true)` (actions, refresh button) sets `this.again` to queue exactly one more run.
- `docker stats --no-stream` runs on its own 10 s poll (keyed by container name), `docker system df` every 60 s; `docker context show`/`inspect` (the remote host for port links) only at init and on manual refresh.
- Exit, crash-loop and unhealthy notifications come from `docker events`, not from diffing polls. `exec` can't stream, so each poll reads the window `[eventsUntil - 30 s, now - 2 s)` (`--until` in the future would block); `seenEvents` drops the overlap. The daemon keeps only a few hundred events, so after a gap over `EVENTS_GAP_S` (window hidden) the next poll diffs container lists instead (`diffExits`). A `stop` event within `STOP_GRACE_MS` of a `die` marks it requested (docker stop/compose down from anywhere); our own actions also set `expectedExit`. Exits are batched (`EXIT_BATCH_MS`, at most `EXIT_MAX_WAIT_MS`).
- `parseLabels` joins comma pieces without `=` back onto the previous value: compose's `config_files` is itself a comma list. `up`/`pull`/`down` and rebuild pass those files, `working_dir` and `environment_file` back to compose (`composeBase` in common.js) and are only offered when `readTextFile` finds the files here. Rebuild (row ⚒/⤓, dashboard) is `up -d --build|--pull always --force-recreate --no-deps <service>`, `--build` when `compose --profile '*' config --format json` gives the service a `build` (no button for a service it doesn't list) (checked once per project).
- Keyboard: the root tracks `this.focus` and handles `on_key_down`; `nextCommand()` "focus" (from `pane.go`, thanks to `focusable`) focuses it; no `cx.bind_keys` (app-wide). Don't use `setBadge`: Herdr itself owns the app badge.
- UI state (`mode`: all/running/problems, collapsed groups) persists in `localStorage`.
- Actions (`act`) shell out to `docker <verb> <id>`, track per-container `busy` state for the spinner, and report failures via `notify`.
- Logs and shell (the hover buttons, `l`, `s`) open as new Herdr tabs via `run("tab.new", { argv })`; the shell runs `sh -c` that prefers bash if the image has it.
- Dashboard (`dashboard.js`, tabs logs, errors, shell, top, history, inspect, changes, compose; the header also shows `problemLine` and 20 s windowed I/O rates, and skips stats while stopped): a row click or `enter` calls `openDashboard(name)`: an `openOverlay` window keyed `corral:<name>` holding a column layout, a `container-corral` block with props `{dashboard, tab}` (main.js's view then delegates to `Dashboard`) over a `{terminal}` block. Each tab is a terminal started with `hc run --bg --rm --name corral-<hash>-<tab>-<4 hex of the script's hash>` running `wrapperScript(tab)`, found again by name with `hc ls` (the fingerprint means a changed script gets a new terminal; `startTerminal` ends that tab's older ones) (never kept in view state: Herdr rebuilds the header on every swap, and calls `close` then, so `close` ends nothing). Wrappers never end on their own (a window closes when its terminal ends); they end their process group once `<appHome>/cache/container-corral/<hash>.alive` is over 20 s old. Opening creates that file, the header refreshes it with `touch -c` every 3 s, ✕ (`closeDashboard`) removes it and kills the terminals. Everything uses the container name, so compose recreating a container doesn't lose the dashboard. Samples (60) live in a module-level `HISTORY` map: Herdr shares module code between copies, but `localStorage` only between views with the same mod and props, and each tab's header has its own props.
- Uses whatever the current docker context is; no host/socket configuration.

## Commits

Conventional Commits: `<type>(<scope>)!: <description>`, subject ≤ 100 chars, blank line before body. Types: `feat fix docs style refactor perf test build ci chore revert`.
