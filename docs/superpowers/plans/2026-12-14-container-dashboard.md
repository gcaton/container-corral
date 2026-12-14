# Container Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Clicking a container in Container Corral opens a floating window for
that container. The window has a live header (facts, CPU/memory sparklines,
start/stop/restart) over a real terminal, with tabs for Logs, Shell, Processes
and Inspect.

**Architecture:**
- **The window.** `openOverlay({kind:"window", key, layout})` holds a column of
  two parts: a `container-corral` mod block (the header, props
  `{dashboard: <name>, tab}`) and a `{terminal}` block.
- **Terminals.** Each tab's terminal is started on demand with
  `hc(["run","--bg",…])` under a fixed name. It is found again with
  `hc(["ls","--json"])` and never tracked in view state, because the header is
  rebuilt on every swap.
- **Cleanup.** Each terminal runs a `sh` wrapper that ends its own process group
  once the header's heartbeat file goes stale.
- **Code layout.** The dashboard lives in `dashboard.js`. Helpers the panel and
  dashboard share move to `common.js`.

**Tech Stack:**
- Herdr GPUI JS runtime (`gpui-kit`, `gpui-base`, `herdr`)
- POSIX `sh` for the wrappers
- Node's test runner against `tests/stub.mjs`

**Spec:** `docs/superpowers/specs/2026-12-14-container-dashboard-design.md`

**Branch:** `feat/container-dashboard`. Commit there and never on main. Don't push.

## Global Constraints

- **Identity is the container name.** Every docker command, window key,
  terminal name and storage key uses the name, never the id.
- **Window key:** `corral:<name>`. Size `width: 760, height: 520`, no `keep`.
- **Terminal names:** `corral-<h>-<tab>`, where `<h>` is an 8-hex FNV-1a hash
  of the name and `<tab>` ∈ `logs|shell|top|inspect`. They must match hc's
  rule: 1–32 chars, `a-z 0-9 - _`.
- **Heartbeat:** `<appHome()>/cache/container-corral/<h>.alive`. The header
  touches it every 3 s. A wrapper ends when the file is missing or more than
  20 s old, checking every 3 s. The env vars `CORRAL_STALE` and `CORRAL_TICK`
  override those two numbers (tests only).
- **Stats:** `docker stats --no-stream --format '{{json .}}' <name>` every
  2 s, only while a dashboard's header is alive.
- **Samples:** keep 60, in `localStorage` under `corral.samples.<name>`.
- **Panel unchanged:**
  - Its polling, hidden-panel pause, notifications and the `l`/`s`/`i` keys
    and hover buttons stay exactly as they are.
  - Only the row click and Enter change, to open the dashboard.
- **Wrappers never end on their own.** Only a stale heartbeat ends them, and
  then the window closes.
- **API checks.** Every Herdr API used must exist in `gpui-kit.d.ts`.
  `herdr-app check mods/container-corral` must pass after every task that
  touches the mod.
- **Commits:** Conventional Commits. Run `node --test 'tests/*.test.mjs'`
  before each one.

## Review Focus

1. **A container stopped when the dashboard opens.** Logs shows its past
   output, then the "waiting for it to start" line. The header shows a start
   button. Pinned in Task 2 (logs script) and Task 4 (header render).
2. **The container is recreated while the dashboard is open** (`compose up`,
   new id, same name). The header shows "not found, waiting" in between, then
   picks the new container up. Logs keeps following. Pinned in Task 4
   (`inspect` failing, then succeeding).
3. **Reopening an already-open dashboard from the panel** reuses the running
   terminals and doesn't start a second `corral-…-logs` (hc refuses a
   duplicate name). Pinned in Task 3.
4. **A tab switch never trips the heartbeat.** A fresh heartbeat file keeps a
   wrapper alive across checks. Pinned in Task 2.
5. **`hc run` or docker fails** (hc missing, docker daemon down). The user
   gets a `notify` error and the panel doesn't throw. Pinned in Task 3.

---

### Task 1: Shared helpers and a multi-file test harness

**Files:**
- Create: `mods/container-corral/common.js`
- Modify: `mods/container-corral/main.js` (helpers at lines 41–53, 71–93, 145–149, 218–232; `portUrl` at 936–947)
- Modify: `tests/helpers.mjs`, `tests/stub.mjs`
- Test: `tests/main.test.mjs` (existing tests must still pass unchanged)

**Interfaces:**
- **Produces, in `common.js`:**
  - `STATE_COLOR`, `parsePorts(text)`, `remoteHost(endpoint)`
  - `dotColor(c)`, `loadJSON(key, fallback)`, `errText(r, e)`
  - `portUrl(p, host) → string|null`: the body of today's method, with
    `this.host` becoming `host`.
  - `main.js` imports them. Its `portUrl(p)` method becomes
    `return portUrl(p, this.host)`.
- **Produces, test harness:**
  - `tests/helpers.mjs` copies every `*.js` in `mods/container-corral/` into
    one temp dir, rewriting `from "gpui-kit|gpui-base|herdr"` to the stub in
    each. It exports `loadModule(file)`, which imports a copied file (e.g.
    `"dashboard.js"`), alongside the existing exports.
  - `stub.mjs` adds the following, with matching resets:
    - `state.hcs` (arg arrays)
    - `state.hc(args)`, defaulting to `{code:0, stdout:"", stderr:""}`
    - `state.overlays` (specs passed to `openOverlay`)
    - `state.closed` (ids passed to `closeOverlay`)
  - `stub.mjs` exports:
    - `hc`, async, records and returns `state.hc(args)`
    - `openOverlay(spec)`, which records and returns `"o<n>"`
    - `closeOverlay(id)`
    - `appHome() → "/app"`

- [ ] **Step 1:** Create `common.js` with those exports, moved verbatim from
  `main.js`. Add `portUrl(p, host)` as described. Import them in `main.js` and
  delete the originals.
- [ ] **Step 2:** Change the harness and stub as described above.
- [ ] **Step 3:** Run `node --test 'tests/*.test.mjs'`. Expected: all 24 pass.
- [ ] **Step 4:** Run `./install.sh`. Expected: "Check passed". This proves
  Herdr resolves `./common.js`.
- [ ] **Step 5:** Commit `refactor: move helpers the dashboard shares into common.js`.

### Task 2: Names, heartbeat path and the tab wrapper scripts

**Files:**
- Create: `mods/container-corral/dashboard.js` (only the pure parts in this task)
- Create: `tests/wrappers.test.mjs`

**Interfaces:**
- **Produces (exported from `dashboard.js`):**
  - `TABS = ["logs","shell","top","inspect"]`
  - `TAB_LABEL = {logs:"Logs", shell:"Shell", top:"Processes", inspect:"Inspect"}`
  - `hashName(name) → string`: 8 lowercase hex chars, FNV-1a 32-bit over the
    UTF-16 code units.
  - `termName(name, tab) → "corral-<hash>-<tab>"`
  - `heartbeatPath(name) → \`${appHome()}/cache/container-corral/${hashName(name)}.alive\``
  - `wrapperScript(tab) → string`: an `sh` script run as
    `sh -c <script> sh <heartbeat> <name>`.

- [ ] **Step 1: Write the failing tests** in `tests/wrappers.test.mjs`. Load
  with `loadModule("dashboard.js")`. Run each script with
  `child_process.spawn("sh", ["-c", script, "sh", hb, name])`, with
  `PATH=<tmp>/bin:$PATH`, `CORRAL_STALE=2` and `CORRAL_TICK=0.2`.
  `<tmp>/bin/docker` is a fake script that prints its arguments, with
  behaviour set by env vars (`FAKE_RUNNING=true|false|missing`).

  ```js
  test("terminal names fit hc's rules and differ per container and tab", () => {
    const n = termName("shop-api-1", "logs");
    assert.match(n, /^corral-[0-9a-f]{8}-logs$/);
    assert.ok(n.length <= 32);
    assert.notEqual(termName("shop-web-1", "logs"), n);
    assert.equal(hashName("shop-api-1"), hashName("shop-api-1"));
  });

  test("heartbeat lives under appHome's cache", () => {
    assert.equal(heartbeatPath("x"), `/app/cache/container-corral/${hashName("x")}.alive`);
  });

  test("a wrapper ends its process group when the heartbeat is missing", async () => {
    // top tab, hb path that doesn't exist → exits within 2 s
  });

  test("a wrapper ends once the heartbeat goes stale", async () => {
    // hb mtime set 10 s in the past with fs.utimesSync → exits within 2 s
  });

  test("a fresh heartbeat keeps a wrapper alive", async () => {
    // touch hb every 0.2 s for 1.5 s → still running; then stop touching → exits within 4 s
  });

  test("logs prints past output, then waits while the container is stopped", async () => {
    // FAKE_RUNNING=false: stdout contains "logs" call output and
    // "container stopped, waiting for it to start"; process still running after 1 s
  });

  test("logs waits for a missing container and follows it when it appears", async () => {
    // FAKE_RUNNING=missing then switch fake (via a state file) to true:
    // stdout shows "waiting for it to start", then a second `logs -f` call
  });
  ```

- [ ] **Step 2:** Run `node --test tests/wrappers.test.mjs`. Expected: FAIL
  (no `dashboard.js`).
- [ ] **Step 3: Implement.** The scripts are exact copy. `PRELUDE` starts
  every tab's script:

  ```sh
  hb=$1; name=$2
  stale=${CORRAL_STALE:-20}; tick=${CORRAL_TICK:-3}
  mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }
  alive() { m=$(mtime "$hb") && [ $(( $(date +%s) - m )) -lt "$stale" ]; }
  ( while sleep "$tick"; do alive || kill -TERM 0; done ) &
  running() { [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ]; }
  dim() { printf '\033[2m%s\033[0m\n' "$1"; }
  ```

  The tab bodies:
  - **logs:**
    ```sh
    since=
    while :; do
      if docker inspect "$name" >/dev/null 2>&1; then
        docker logs -f --tail 300 ${since:+--since "$since"} "$name"
        since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
      fi
      dim "— container stopped, waiting for it to start —"
      until running; do sleep 2; done
    done
    ```
  - **shell:**
    ```sh
    while :; do
      if running; then docker exec -it "$name" sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'; dim "— shell ended. Press Enter for a new one —"
      else dim "— container isn't running. Press Enter to try again —"; fi
      read _
    done
    ```
  - **top:** `while :; do clear; docker top "$name" 2>&1; sleep 2; done`
  - **inspect:**
    ```sh
    while :; do docker inspect "$name" 2>&1 | ${PAGER:-less}; dim "— press Enter to show it again —"; read _; done
    ```

  The tests need the "since" behaviour and the hb file only, so `sleep 2` in
  the logs loop may use `$tick`.
- [ ] **Step 4:** Run `node --test 'tests/*.test.mjs'`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(dashboard): terminal names and self-cleaning tab wrappers`.

### Task 3: Opening, switching and closing the window

**Files:**
- Modify: `mods/container-corral/dashboard.js`
- Create: `tests/dashboard.test.mjs`

**Interfaces:**
- **Consumes:** `termName`, `heartbeatPath`, `wrapperScript` (Task 2), and
  `hc`, `exec`, `openOverlay`, `closeOverlay`, `notify` (herdr).
- **Produces:**
  - `async ensureTerminal(name, tab) → string|null`: the address.
    1. `hc(["ls","--json"])`, then find `terminals[]` with
       `name === termName(name, tab)` and `state === "live"`, and return its
       `address`.
    2. Otherwise run `hc(["run","--bg","--json","--no-parent","--rm","--name",termName(name,tab),"--","sh","-c",wrapperScript(tab),"sh",heartbeatPath(name),name])`
       and return the parsed `address`.
    3. On a nonzero code or a throw, `notify({title:"Couldn't open <TAB_LABEL>", body: errText(...), level:"error"})`
       and return `null`.
  - `async beat(name)`: `exec("mkdir",["-p",<dir>])` the first time, then
    `exec("touch",[heartbeatPath(name)])`.
  - `async openDashboard(name, tab = "logs") → string|null`:
    1. `await beat(name)` first, so the new wrapper doesn't see a missing file.
    2. `ensureTerminal`.
    3. `openOverlay(dashboardSpec(name, tab, address))`.
  - `dashboardSpec(name, tab, address)`:
    ```js
    { kind: "window", key: `corral:${name}`, width: 760, height: 520,
      layout: { type: "column", children: [
        { type: "block", size: { px: HEADER_PX }, content: { mod: "container-corral", props: { dashboard: name, tab } } },
        { type: "block", content: { terminal: address } } ] } }
    ```
    `HEADER_PX = 150` (exported; adjust after the real run in Task 6).
  - `async closeDashboard(name, overlayId)`:
    1. `exec("rm",["-f",heartbeatPath(name)])`.
    2. `hc(["kill", addr])` for each live terminal whose name starts with
       `corral-<hash>-`.
    3. `closeOverlay(overlayId)`.

- [ ] **Step 1: Write the failing tests** in `tests/dashboard.test.mjs`. Use
  `state.hc` to fake `ls`/`run`.

  ```js
  test("opening starts the logs terminal and a window keyed by name", async () => {
    // ls → {terminals:[]}, run → {"address":"t30"}
    await openDashboard("shop-api-1");
    const run = state.hcs.find((a) => a[0] === "run");
    assert.deepEqual(run.slice(0, 7), ["run","--bg","--json","--no-parent","--rm","--name",termName("shop-api-1","logs")]);
    assert.equal(run.at(-1), "shop-api-1");
    assert.equal(state.overlays[0].key, "corral:shop-api-1");
    assert.deepEqual(state.overlays[0].layout.children[1].content, { terminal: "t30" });
    assert.deepEqual(state.overlays[0].layout.children[0].content.props, { dashboard: "shop-api-1", tab: "logs" });
    assert.ok(state.execs.some((e) => e[0] === "touch"), "heartbeat before the terminal starts");
  });

  test("reopening reuses a live terminal instead of starting another", async () => {
    // ls lists {name: termName(...,"logs"), state:"live", address:"t30"}
    await openDashboard("shop-api-1");
    assert.ok(!state.hcs.some((a) => a[0] === "run"));
    assert.deepEqual(state.overlays[0].layout.children[1].content, { terminal: "t30" });
  });

  test("a failing hc run notifies and opens no window", async () => {
    // run → {code:1, stderr:"boom"}
    assert.equal(await openDashboard("x"), null);
    assert.equal(state.overlays.length, 0);
    assert.match(state.notes[0].title, /Couldn't open Logs/);
  });

  test("closing removes the heartbeat, kills only this container's terminals, closes the window", async () => {
    // ls lists corral-<h>-logs t30, corral-<h>-shell t31, corral-<other>-logs t40, an unnamed t9
    await closeDashboard("shop-api-1", "o1");
    assert.deepEqual(state.hcs.filter((a) => a[0] === "kill").map((a) => a[1]).sort(), ["t30","t31"]);
    assert.ok(state.execs.some((e) => e[0] === "rm" && e.at(-1) === heartbeatPath("shop-api-1")));
    assert.deepEqual(state.closed, ["o1"]);
  });
  ```

- [ ] **Step 2:** Run `node --test tests/dashboard.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement the functions above.
- [ ] **Step 4:** Run `node --test 'tests/*.test.mjs'` and
  `herdr-app check mods/container-corral`. Expected: all pass, and "Check
  passed".
- [ ] **Step 5:** Commit `feat(dashboard): open, reuse and close dashboard windows`.

### Task 4: The header view

**Files:**
- Modify: `mods/container-corral/dashboard.js`
- Test: `tests/dashboard.test.mjs`

**Interfaces:**
- **Consumes:**
  - `openDashboard`, `closeDashboard`, `beat`, `TABS`, `TAB_LABEL` (Tasks 2–3)
  - `dotColor`, `portUrl`, `remoteHost`, `errText`, `loadJSON` (Task 1)
- **Produces:**
  - `parseSize(text) → number` bytes. Handles `B kB KB MB GB TB KiB MiB GiB
    TiB`, decimal or binary, e.g. `"210.5MiB"` → 220725248.
  - `parseStats(line) → {cpu, mem, limit, net, block, pids}`:
    - `cpu`: a float from `CPUPerc`.
    - `mem` and `limit`: bytes, from the two halves of `MemUsage`.
    - `net` and `block`: the raw `NetIO`/`BlockIO` text.
    - `pids`: the `PIDs` string.
  - `parseInspect(json) → {state, health, startedAt, restarts, image, project, service, ports}`:
    - `json` is the first element of `docker inspect` output.
    - `ports` is a list of `{ip, host, label, tcp, tls}`, the same shape as
      `parsePorts`, built from `NetworkSettings.Ports`.
  - `sparkBars(samples, key, max) → number[]`: heights from 0 to 1, one per
    sample.
  - `class Dashboard`:
    - `init(props, cx)`, `render(cx)`
    - `poll(cx)`, `refreshInspect(cx)`, `act(verb, cx)`
    - `switchTab(tab, cx)`, `close(cx)`
- **Behaviour:**
  - `init` reads `props.dashboard`/`props.tab` and loads samples from
    `localStorage`. Unless `checking()`, it starts:
    - `cx.timer.every(2000, poll)`
    - `cx.timer.every(3000, () => beat(name))`
    - `refreshInspect`, and `docker context inspect` → `this.host`
  - `poll` runs `docker stats`, appends `{t, cpu, mem, limit}`, trims to 60,
    and saves to `localStorage`. On a nonzero code it calls `refreshInspect`.
  - `refreshInspect`: on success it sets `this.info`. On failure it sets
    `this.info = null` and `this.missing = true`, so the header shows "not
    found, waiting".
  - `act(verb)` runs `docker <verb> <name>`, then `refreshInspect`. It shows a
    busy state, and failures go to `notify`.
  - `switchTab(tab)` calls `openDashboard(name, tab)`.
  - The ✕ button calls `closeDashboard(name, props.overlay)`.
  - `close(cx)` (Herdr's hook) does nothing that kills. It's called on every
    swap.
  - Every button calls `cx.stop_propagation()` first, so a press on a control
    doesn't drag the window.
- **Element ids** (the tests click these):
  - `dash-tab-<tab>`, `dash-close`
  - `dash-start`, `dash-stop`, `dash-restart`
  - `dash-port-<label>`
- **Text the tests read:**
  - the label, `"Up …"` or `"Exited …"`
  - `"12 %"`, `"210 MB / 512 MB"`
  - `"not found, waiting"`, `"restarts 2"`

- [ ] **Step 1: Write the failing tests:**
  ```js
  test("parses docker stats and sizes", () => {
    const s = parseStats(JSON.stringify({ CPUPerc: "12.34%", MemUsage: "210MiB / 512MiB", NetIO: "1.2MB / 80kB", BlockIO: "0B / 4.1MB", PIDs: "7" }));
    assert.equal(s.cpu, 12.34);
    assert.equal(s.mem, 210 * 2 ** 20);
    assert.equal(s.limit, 512 * 2 ** 20);
    assert.equal(parseSize("1.5kB"), 1500);
  });
  test("parses inspect: restarts, health, ports, compose labels", () => { /* fixture with RestartCount 2, Health unhealthy, 443/tcp→8443 tls, compose labels */ });
  test("sparklines scale CPU past 100 % and memory to the limit", () => {
    assert.deepEqual(sparkBars([{cpu:50},{cpu:200}], "cpu", 100), [0.25, 1]);
  });
  test("samples survive the header being rebuilt", async () => { /* poll twice on view A, new view B with the same name → B.samples.length === 2 */ });
  test("keeps 60 samples", async () => { /* 65 polls → 60 */ });
  test("tabs swap the terminal, and ✕ closes everything", async () => {
    // click dash-tab-shell → state.hcs has run … termName(name,"shell"); a new overlay with the same key and tab "shell"
    // click dash-close → kill calls and closeOverlay(props.overlay)
  });
  test("a stopped container offers start; a running one stop and restart", async () => { /* render with inspect state exited / running; check ids present */ });
  test("a missing container shows 'not found, waiting', then recovers", async () => {
    // inspect exits 1 → text "not found, waiting"; inspect succeeds → text gone, info set
  });
  test("start runs docker start by name and refreshes", async () => { /* click dash-start → execs include ["docker","start","shop-api-1"] then inspect */ });
  ```
  Build the view through `makeView`-style plumbing: add
  `makeDashboard(props)` to `tests/helpers.mjs`, reusing the fake `cx`.
- [ ] **Step 2:** Run `node --test tests/dashboard.test.mjs`. Expected: the
  new tests fail.
- [ ] **Step 3: Implement.** Use the panel's look:
  - `theme()` keys
  - text sizes 11–13
  - `h_flex`/`v_flex`
  - `t[dotColor(...)]` for the state dot

  Layout of the header:
  - **Row 1:** dot, label (service or name), `project · image`, status text,
    action buttons, ✕.
  - **Row 2:** CPU block and memory block, each a label, about 60 bars of
    `div().w(3).h(<bar px>)` aligned to the bottom, and the current value.
  - **Row 3:** port links, `restarts N`, `net …`, `block …`, `pids …`.
  - **Row 4:** the tab strip. The active tab uses `t.hover` for its
    background and `t.foreground` for its text.

  CPU's max is `Math.max(100, ...cpu)`. Memory's max is the latest `limit`,
  else the highest `mem`. Format bytes as `"210 MB"` (decimal, no decimals at
  or above 10).
- [ ] **Step 4:** Run `node --test 'tests/*.test.mjs'` and
  `herdr-app check mods/container-corral`. Expected: all pass.
- [ ] **Step 5:** Commit `feat(dashboard): live header with charts, actions and tabs`.

### Task 5: Wire the panel to the dashboard

**Files:**
- Modify: `mods/container-corral/main.js` (`init` at 235, `render` at 1064, row `on_click` at 913–917, `onKey` at 837)
- Modify: `tests/main.test.mjs:244-262`

**Interfaces:**
- **Consumes:** `Dashboard`, `openDashboard` (Tasks 3–4).
- **Produces:**
  - `Containers.init(props, cx)` first checks `props?.dashboard`. If set, it
    makes `this.dash = new Dashboard()`, calls `this.dash.init(props, cx)` and
    returns.
  - `render` returns `this.dash.render(cx)` when `this.dash` is set.
  - `close(cx)` forwards to `this.dash` if there is one.
  - `openDashboard(c)` on the panel calls
    `cx.spawn(async () => { await openDashboard(c.name); })`.

- [ ] **Step 1: Update the tests:**
  - In "keys move the selection, open logs and copy", Enter now opens the
    dashboard: assert `state.overlays.at(-1).key === "corral:a"` after
    `await t.settle()`.
  - Add `t.key("l")` and assert the old logs argv.
  - Add a new test: clicking `row-<id>` opens the dashboard and doesn't call
    `run("tab.new")`.
  - Add a new test: `new Containers().init({dashboard:"x"}, cx)` renders the
    dashboard's text and starts no panel polling (no `ps` exec).
- [ ] **Step 2:** Run `node --test 'tests/*.test.mjs'`. Expected: the updated
  tests fail.
- [ ] **Step 3:** Implement as above. Clicking the row and pressing Enter call
  the panel's `openDashboard(c, cx)`. `l` keeps `openLogs`. The hover buttons
  are unchanged.
- [ ] **Step 4:** Run the tests and `./install.sh`. Expected: all pass, and
  "Check passed".
- [ ] **Step 5:** Commit `feat: clicking a container opens its dashboard`.

### Task 6: Real run, then the docs

**Files:**
- Modify: `README.md`, `RECIPE.md`, `CLAUDE.md`, `preview.png`
- Possibly modify: `mods/container-corral/dashboard.js` (`HEADER_PX` and any
  fixes the run finds, with a test for each fix)

- [ ] **Step 1: Set up demo containers.** Start a demo compose project in the
  scratchpad, `shop` with `api` (a looping logger) and `web` (nginx with a
  port), as in the earlier preview work. Then `./install.sh`.
- [ ] **Step 2: Walk through the dashboard.** Open the dashboard from the panel
  (`herdr-app shot` to look):
  - charts fill within about 10 s;
  - every tab shows its terminal;
  - Shell takes input;
  - switching back to Logs keeps its scrollback.
- [ ] **Step 3: Stop and start the container.** Run `docker stop`/`start` on
  `shop-api-1` with Logs showing. Expected: the window stays open, the waiting
  line appears, and logs resume with nothing repeated.
- [ ] **Step 4: Recreate the container.** Run `docker compose up -d
  --force-recreate api`. Expected: the window stays open, the header shows
  "not found, waiting" briefly and then recovers, and logs resume.
- [ ] **Step 5: Close with ✕.** Then `hc ls --json`. Expected: no `corral-*`
  terminals and no `.alive` file.
- [ ] **Step 6: Switch layouts.** Open a dashboard again, then switch layouts
  and back (`herdr-app do layout.switch`, or whatever the commands list
  names). Within about 25 s: no `corral-*` terminals.
- [ ] **Step 7: Check docker calls stop.** With no dashboard open,
  `scratchpad/count.py` shows no `docker stats <name>` calls.
- [ ] **Step 8: Update the docs.**
  - **README:** the features list, keys (Enter opens the dashboard; `l`
    follows logs in a tab), and "What it runs" (adds `hc` and the heartbeat
    file).
  - **RECIPE.md:** each section.
  - **CLAUDE.md:** the architecture notes (the dashboard, wrappers, heartbeat,
    names), `common.js`/`dashboard.js`, and the imports list.
  - **`preview.png`:** a new one with a demo container's dashboard open,
    showing no real container names.
- [ ] **Step 9: Clean up.** Remove the demo project
  (`docker compose down`). Run all tests and `./install.sh`.
- [ ] **Step 10:** Commit `docs: describe the container dashboard` (plus a
  `fix(dashboard): …` commit for each fix found).
