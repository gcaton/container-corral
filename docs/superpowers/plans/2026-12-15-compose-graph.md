# Compose Connectivity Graph Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A graph button on a compose project's header opens a window showing the project's services as boxes, with lines for declared dependencies and tags for heavily used services.

**Architecture:** A new `mods/container-corral/graph.js` holds two pure functions (`composeGraph`: compose config → nodes and edges; `layoutGraph`: graph → hubs, columns, rows) and a `Graph` view that draws them. `main.js` opens it with `openOverlay` and, in the window's copy of the mod, delegates to `Graph` when `props().graph` is set, as it already does for `Dashboard`. Where edges come from, layout, and drawing stay separate so a live-connection source can be added later.

**Tech Stack:** Plain ES modules run by Herdr's GPUI JS runtime (`gpui-kit`, `gpui-base`, `herdr`; see `gpui-kit.d.ts`). No dependencies, no build. Tests: `node --test 'tests/*.test.mjs'` against `tests/stub.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-15-compose-graph-design.md`. Read it first; this plan does not repeat its reasoning.

## Global Constraints

- No environment value may reach the screen, a tooltip, a log, `localStorage` or a notification. Values are read only to look for names.
- Wording is "depends on" and "mentioned in config" / "mentions". Never "talks to" or "traffic".
- The button and the `g` key are offered only when `info && this.composeLocal[composeKey(project, info)]`.
- `HUB_MIN = 6`: a service with edges from 6 or more others is a hub.
- Window: `kind: "window"`, key `corral-graph:<project>`, no `keep`, props `{ graph: { project, info } }`.
- State poll: `docker ps -a --filter label=com.docker.compose.project=<project> --format '{{json .}}'` every 4000 ms; compose config read only on open and on refresh.
- Deterministic layout: the same config gives the same columns and rows.
- Every interactive element has a stable `.id(...)`. Controls stop mouse-down propagation (the window is dragged by any press a control doesn't stop).
- Inside `init`, skip exec and timers while `checking()` is true.
- Conventional Commits, subject ≤ 100 chars. A test with every behaviour change. Run `./install.sh` (which runs `herdr-app check`) after edits to the mod.
- Real container or service names from the user's machine never go in the repo: fixtures use made-up names.

## Review Focus

1. A compose config that isn't the tidy shape: `environment` as a list (`["A=b"]`), values that are `null` or numbers, `depends_on` as a list, a `depends_on` entry naming a service that isn't in `services`. Expected: a graph of what is valid, no throw. (Task 1)
2. A project where every other service uses one service (7 services all depending on `db`): `db` is a hub and nothing else has an edge. Expected: the 6 users in one column with tags, not in "not linked", and a non-zero size. (Task 2)
3. A large project (200 services, 600 edges). Expected: `layoutGraph` returns in well under a second, and the window is capped and scrolls. (Task 2)
4. Refresh after the compose file lost the service being hovered, or lost all services. Expected: hover is cleared, nothing throws, the empty note shows. (Task 3)
5. Containers that don't fit the config: a container whose service label isn't in the config, a service with several containers, a service with none. Expected: the first is ignored, the others show `×N` / "not created". (Task 3)

---

### Task 1: Compose config → graph

**Files:**
- Modify: `mods/container-corral/common.js` (`composeBuilds`, near line 110)
- Create: `mods/container-corral/graph.js`
- Create: `tests/graph.test.mjs`

**Interfaces:**
- Produces, in `common.js`:
  `composeConfig(project, info): Promise<{ config: object } | { error: string }>`: runs `composeBase(project, info)` + `["--profile", "*", "config", "--format", "json"]` with `{ timeout: 30000 }`; `error` is `errText(r, e)` for a non-zero exit, a throw or unparsable JSON. `composeBuilds` is rewritten on top of it and keeps its signature and behaviour.
- Produces, in `graph.js`:
  `composeGraph(config): { nodes: { name: string, aliases: string[] }[], edges: { from: string, to: string, kind: "depends" | "mentions" }[] }`: nodes sorted by name, edges sorted by `from` then `to`, at most one edge per ordered pair (`depends` wins), no self edges.

- [ ] **Step 1: Write the failing tests** in `tests/graph.test.mjs` (`const { composeGraph } = await loadModule("graph.js")`):

```js
const cfg = (services) => ({ services });

test("depends_on in map and list form, and links, give depends edges", () => {
  const g = composeGraph(cfg({
    web: { depends_on: { api: { condition: "service_started" } } },
    api: { depends_on: ["db"], links: ["cache:redis"] },
    db: {}, cache: {},
  }));
  assert.deepEqual(g.nodes.map((n) => n.name), ["api", "cache", "db", "web"]);
  assert.deepEqual(g.edges, [
    { from: "api", to: "cache", kind: "depends" },
    { from: "api", to: "db", kind: "depends" },
    { from: "web", to: "api", kind: "depends" },
  ]);
});

test("a name where a host goes is a mentions edge; a path or a longer name is not", () => {
  const env = (o) => ({ environment: o });
  const g = composeGraph(cfg({
    a: env({ U: "http://log:5341" }),
    b: env({ C: "Server=db,1433;User=sa" }),
    c: env({ Q: "amqp://u:p@rabbitmq" }),
    d: env({ H: "LOG" }),
    e: env({ P: "/var/log/app.log", D: "/data/db", S: "http://search-api:80/x" }),
    f: env({ S: "http://search:80" }),
    log: {}, db: {}, rabbitmq: {}, search: {}, "search-api": {},
  }));
  assert.deepEqual(g.edges.map((e) => `${e.from}>${e.to}:${e.kind}`), [
    "a>log:mentions", "b>db:mentions", "c>rabbitmq:mentions", "d>log:mentions",
    "e>search-api:mentions", "f>search:mentions",
  ]);
});

test("container_name and network aliases count as names; depends wins over mentions", () => {
  const g = composeGraph(cfg({
    api: { depends_on: ["db"], environment: { A: "tcp://sql:1433", B: "http://pg-main:5432", C: "http://db:1" } },
    db: { container_name: "pg-main", networks: { default: { aliases: ["sql"] } } },
  }));
  assert.deepEqual(g.edges, [{ from: "api", to: "db", kind: "depends" }]);
});

test("untidy configs don't throw", () => {
  const g = composeGraph(cfg({
    a: { environment: ["U=http://b:80", "EMPTY"], depends_on: ["ghost"] },
    b: { environment: { N: 5, Z: null } },
    c: null,
  }));
  assert.deepEqual(g.edges, [{ from: "a", to: "b", kind: "mentions" }]);
  assert.deepEqual(composeGraph({}), { nodes: [], edges: [] });
  assert.deepEqual(composeGraph(null), { nodes: [], edges: [] });
});

test("profile-only services are nodes like any other", () => {
  assert.equal(composeGraph(cfg({ a: {}, tools: { profiles: ["debug"] } })).nodes.length, 2);
});
```

Add to `tests/main.test.mjs` (or wherever `composeBuilds` is tested): `composeConfig` returns `{ error }` containing the stderr for exit code 1 and for stdout `"not json"`, and `composeBuilds` still returns `null` in both cases.

- [ ] **Step 2: Run to verify they fail.** `node --test tests/graph.test.mjs` → FAIL: cannot find `graph.js`.

- [ ] **Step 3: Implement `composeConfig` and rebase `composeBuilds` on it.**

- [ ] **Step 4: Implement `composeGraph`.** The mention rule, per name `n` (service name, `container_name`, each network alias), tested against each string environment value (a list entry counts from after its first `=`):

```js
const mention = (n) => new RegExp(`(^|://|@|=\\s*(tcp:)?)${escapeRegExp(n)}(:\\d+|[,;/]|\\s*$)`, "i");
```

A name matching the service's own names is skipped.

- [ ] **Step 5: Run.** `node --test 'tests/*.test.mjs'` → all pass.

- [ ] **Step 6: Commit.** `git commit -m "feat(graph): read a compose config into services and their links"`

---

### Task 2: Hubs and layout

**Files:**
- Modify: `mods/container-corral/graph.js`
- Modify: `tests/graph.test.mjs`

**Interfaces:**
- Consumes: `composeGraph` output.
- Produces:
  - `export const HUB_MIN = 6`
  - `layoutGraph(graph, hubMin = HUB_MIN): Layout` where

```ts
type Layout = {
  hubs: { name: string, count: number, row: number }[],      // most used first, then by name; row 0..
  columns: string[][],        // columns[0] is leftmost; each is the service names top to bottom; no hubs, no loose
  loose: string[],            // "not linked": no edges at all, alphabetical
  edges: { from: string, to: string, kind: "depends" | "mentions", hub: boolean }[], // every edge; hub = `to` is a hub
  tags: Record<string, { hub: string, kind: "depends" | "mentions" }[]>,            // per service, in hubs order
  uses: Record<string, string[]>,     // name → what it has an edge to, sorted
  usedBy: Record<string, string[]>,   // name → what has an edge to it, sorted
};
```

  Pixels are not part of the layout; the view turns column/row into positions.

Rules (spec: Hubs, Layout):
- `count` is the number of distinct services with an edge to it, either kind.
- Ranking uses only edges whose target is not a hub. A service's column index from the right is its longest path to a service with no such outgoing edge; `columns` is that reversed so dependants are on the left. An edge that closes a cycle is left out of ranking (walk services in name order, depth first; a back edge is skipped) and stays in `edges`.
- A hub's own outgoing edges stay in `edges` with `hub: false` unless their target is also a hub; hubs are never in `columns`.
- `loose` is services that are not hubs and have no edge in or out, hub edges included. A service whose only edges go to hubs is in the rightmost ordinary column.
- Row order: start alphabetical in every column, then 4 passes alternating right-to-left and left-to-right, sorting each column by the mean row of its neighbours in the adjacent column already placed (services with no such neighbour keep their relative order; ties by name).

- [ ] **Step 1: Write the failing tests.** A helper `g(edges, extra = [])` builds a graph from `"a>b"` strings (`"a>b?"` for mentions) plus unlinked names.

```js
test("a chain is one column per link, dependants on the left", () => {
  assert.deepEqual(layoutGraph(g(["web>api", "api>db"])).columns, [["web"], ["api"], ["db"]]);
});

test("a service used by HUB_MIN others becomes a hub: tags, no column, users not loose", () => {
  const users = ["a", "b", "c", "d", "e", "f"];
  const l = layoutGraph(g(users.map((u) => `${u}>db`)));
  assert.deepEqual(l.hubs, [{ name: "db", count: 6, row: 0 }]);
  assert.deepEqual(l.columns, [users]);
  assert.deepEqual(l.loose, []);
  assert.deepEqual(l.tags.a, [{ hub: "db", kind: "depends" }]);
  assert.ok(l.edges.every((e) => e.hub));
});

test("one user short of HUB_MIN is an ordinary service with drawn edges", () => {
  const l = layoutGraph(g(["a>db", "b>db", "c>db", "d>db", "e>db"]));
  assert.deepEqual(l.hubs, []);
  assert.deepEqual(l.columns, [["a", "b", "c", "d", "e"], ["db"]]);
  assert.ok(l.edges.every((e) => !e.hub));
});

test("hubs are ordered by use, then name, and tags follow that order", () => {
  const seven = ["a", "b", "c", "d", "e", "f", "h"];
  const l = layoutGraph(g([...seven.map((u) => `${u}>log`), ...seven.slice(0, 6).flatMap((u) => [`${u}>db`, `${u}>amqp?`])]));
  assert.deepEqual(l.hubs.map((h) => `${h.name}:${h.count}`), ["log:7", "amqp:6", "db:6"]);
  assert.deepEqual(l.tags.a.map((t) => `${t.hub}:${t.kind}`), ["log:depends", "amqp:mentions", "db:depends"]);
});

test("a cycle through mentions edges still lays out, and both edges are kept", () => {
  const l = layoutGraph(g(["a>b", "b>a?", "b>c"]));
  assert.equal(l.columns.flat().length, 3);
  assert.equal(l.edges.length, 3);
});

test("services with no edges go to loose, alphabetical", () => {
  assert.deepEqual(layoutGraph(g(["a>b"], ["z", "m"])).loose, ["m", "z"]);
});

test("rows are ordered to keep lines short", () => {
  // x and y use only q; p is used only by w. q should sit beside x and y, not between unrelated rows.
  const l = layoutGraph(g(["w>p", "x>q", "y>q", "v>p"]));
  assert.deepEqual(l.columns, [["v", "w", "x", "y"], ["p", "q"]]);
});

test("uses and usedBy list neighbours", () => {
  const l = layoutGraph(g(["a>b", "c>b"]));
  assert.deepEqual(l.usedBy.b, ["a", "c"]);
  assert.deepEqual(l.uses.a, ["b"]);
});

test("the same graph always gives the same layout, whatever the input order", () => {
  const edges = ["web>api", "api>db", "jobs>api", "jobs>ref", "api>ref"];
  assert.deepEqual(layoutGraph(g(edges)), layoutGraph(g([...edges].reverse())));
});

test("empty and single-service graphs", () => {
  assert.deepEqual(layoutGraph({ nodes: [], edges: [] }).columns, []);
  assert.deepEqual(layoutGraph(g([], ["solo"])).loose, ["solo"]);
});

test("the reference shape: 28 services, three hubs, 8 drawn edges, 8 loose", () => {
  const l = layoutGraph(composeGraph(REFERENCE));
  assert.deepEqual(l.hubs.map((h) => h.count), [14, 12, 10]);
  assert.equal(l.edges.length, 44);
  assert.equal(l.edges.filter((e) => !e.hub).length, 8);
  assert.equal(l.edges.filter((e) => e.kind === "mentions").length, 1);
  assert.equal(l.loose.length, 8);
});

test("200 services and 600 edges lay out in under a second", () => {
  const t = performance.now();
  layoutGraph(bigGraph(200, 600)); // deterministic pseudo-random, edges only from lower to higher index
  assert.ok(performance.now() - t < 1000);
});
```

Fixture `REFERENCE` (in `tests/graph-fixture.mjs`): a made-up compose config with demo names (`orders-api`, `orders-web`, `store`, `queue`, `logs`, …), 28 services:
- three hubs: one with 13 `depends_on` users plus 1 service that only names it in an environment URL (count 14), one with 12 `depends_on` users, one with 10;
- 8 other `depends_on` edges: one service used by 3 others, five used by 1 each;
- 8 services with no links at all.

- [ ] **Step 2: Run to verify they fail.** `node --test tests/graph.test.mjs` → FAIL: `layoutGraph` is not a function.

- [ ] **Step 3: Implement `HUB_MIN` and `layoutGraph`** by the rules above.

- [ ] **Step 4: Run.** `node --test 'tests/*.test.mjs'` → all pass.

- [ ] **Step 5: Commit.** `git commit -m "feat(graph): lay services out in dependency columns, with hubs set apart"`

---

### Task 3: The graph window

**Files:**
- Modify: `mods/container-corral/graph.js` (the `Graph` view, `openGraph`, `graphSpec`)
- Modify: `mods/container-corral/main.js` (`init` near line 213, and wherever `render`, `onKey` and `close` delegate to `this.dash`)
- Modify: `tests/stub.mjs`, `tests/helpers.mjs`
- Modify: `tests/graph.test.mjs`

**Interfaces:**
- Consumes: `composeConfig`, `composeGraph`, `layoutGraph`, and from `common.js` `STATE_COLOR`, `dotColor`, `parsePorts`, `errText`; from `dashboard.js` `openDashboard(name)`; the panel's `docker ps` line parser (export it from `main.js`'s home or move it to `common.js` if it is not already shared).
- Produces:
  - `graphSpec(project, info): OverlaySpec` → `{ mod: "container-corral", kind: "window", key: \`corral-graph:${project}\`, props: { graph: { project, info } }, width, height }` (size: builder's call for the first open; see Step 5).
  - `openGraph(project, info): string` → `openOverlay(graphSpec(project, info))`.
  - `class Graph` with `init(_props, cx)`, `render(cx)`, `onKey(e, cx)`, and for tests `drawnEdges(): { from, to, kind, lit: boolean }[]`: the edges painted in the current state.
  - `main.js`: when `props()?.graph`, `this.graph = new Graph(); this.graph.init(undefined, cx)`, and delegate as for `this.dash`.
  - `tests/helpers.mjs`: `makeGraph(props, { live = false } = {})`, like `makeDashboard`.
  - `tests/stub.mjs`: `PathBuilder` (`fill()`, `stroke(w)` returning a chainable recorder with `move_to`, `line_to`, `curve_to`, `cubic_bezier_to`, `add_polygon`, `close`, `dash_array`, `build`), and `paint_path(path, color)` on the harness `cx` returning an element.

Element ids: box `gn-<service>`, hub `gh-<name>`, tag `gt-<service>-<hub>`, refresh `g-refresh`, close `g-close`.

Behaviour (spec: What a box shows, Interaction, When things go wrong):
- `init`: read `props().graph`; unless `checking()`, load the config and start the 4000 ms state poll. The poll is skipped while the app window is hidden, by the same window test `active()` in `main.js` uses (not its `renderedAt` probe).
- At rest `drawnEdges()` is every edge with `hub: false`, `lit: false`. Hovering box `X`: those edges with `lit` true where `from` or `to` is `X`. Hovering hub `H`: also `H`'s incoming edges, all lit. Hovering tag `X`→`H`: also that one edge, lit.
- Unlit boxes and edges are dimmed while anything is hovered.
- Box: name (truncated, full name in tooltip), state dot, published ports when running. Tooltip adds "depends on: …", "mentions: …", "used by: …" from `uses`/`usedBy` and the edge kinds; lines with nothing to list are left out.
- Containers are matched by the `com.docker.compose.service` label. None: dim dot, tooltip "not created". Several: `×N` and the worst state (a non-running state beats running). A container whose service isn't in the config is ignored.
- Click on a box with exactly one container: `openDashboard(thatContainer.name)`. Otherwise nothing.
- Header: project name, `"<n> services, <m> links"`, legend (solid "depends on", dashed "mentioned in config"), refresh, close. Close and Esc call `closeOverlay(props().overlay)`.
- Config error: the `error` text and the refresh button; no `notify`. No edges at all: boxes plus "No links are declared in this project's compose files." A failed `docker ps` keeps the last states and dims the dots.
- Refresh re-reads the config and clears hover.

- [ ] **Step 1: Throwaway check of drawing in the real runtime.** In a scratch copy of the mod (not committed), render a 400×200 relative container with two absolutely positioned boxes and one stroked cubic path, one dashed, via `cx.paint_path(PathBuilder.stroke(1.5)…build(), color)`. Run `herdr-app check` on it, then look at it in Herdr. Establish: what the path's coordinates are relative to, whether `dash_array` works on a stroke, and whether a painted path can sit under absolutely positioned children inside a scroll area. If curves cannot be placed reliably, draw edges as right-angled runs of thin `div`s instead. Record what was found in a comment above the edge-drawing function in `graph.js`. `drawnEdges()` and every test below are the same either way.

- [ ] **Step 2: Extend the stub and helpers** (`PathBuilder`, `cx.paint_path`, `makeGraph`).

- [ ] **Step 3: Write the failing tests.** `open(services, ps = [])` sets `state.exec` to answer `compose … config` with `JSON.stringify({ services })` and `docker ps` with `ps` lines, then `makeGraph({ graph: { project: "shop", info }, overlay: "o1" }, { live: true })` and `settle()`.

```js
test("boxes, hubs and tags render with ids; hub edges are not drawn at rest", async () => {
  const t = await open(hubServices()); // a..f depend on db; web depends on a
  const { els } = t.render();
  assert.ok(els.has("gn-web") && els.has("gh-db") && els.has("gt-a-db"));
  assert.deepEqual(t.view.drawnEdges(), [{ from: "web", to: "a", kind: "depends", lit: false }]);
});

test("hovering a hub draws its edges lit; leaving hides them", async () => { /* hover gh-db → 7 edges, 6 lit to db */ });
test("hovering a box lights only its own edges", async () => { /* … */ });
test("a box shows state and ports; none is 'not created'; several is ×N with the worst state", async () => { /* tooltips and texts */ });
test("a container whose service isn't in the config is ignored", async () => { /* no throw, no box */ });
test("clicking a box with one container opens its dashboard; with none or several does nothing", async () => { /* state.overlays / hc calls as dashboard tests check */ });
test("the header counts services and links, and close closes the overlay", async () => {
  /* texts include "8 services, 7 links"; click g-close → state.closed deep-equals ["o1"]; key "escape" too */
});
test("a failed compose config shows its error and a refresh, and no notification", async () => { /* state.notes.length === 0 */ });
test("no edges: the boxes and the 'No links are declared' line", async () => { /* … */ });
test("refresh after the hovered service is gone clears hover and doesn't throw", async () => { /* then to zero services */ });
test("a failed docker ps keeps the last states", async () => { /* tick() with exec failing */ });
test("the state poll runs docker ps with the project filter and never re-reads the config", async () => {
  /* after tick(): state.execs has one more `ps` containing "label=com.docker.compose.project=shop", still one `config` */
});
test("no environment value reaches any text or tooltip", async () => {
  const t = await open({ api: { environment: { DSN: "postgres://u:hunter2@db:5432/x" } }, db: {} });
  const { texts, els } = t.render();
  const all = JSON.stringify([texts, [...els.values()].map((e) => e.tooltip)]);
  assert.ok(!all.includes("hunter2") && !all.includes("postgres://"));
});
test("main.js delegates to Graph when props().graph is set", async () => { /* makeView({ props: { graph: … } }).render() has g-close */ });
```

Write each body in the style of `tests/dashboard.test.mjs`; the comments above state the assertions.

- [ ] **Step 4: Run to verify they fail.** `node --test tests/graph.test.mjs` → FAIL: `Graph` is not exported.

- [ ] **Step 5: Implement `Graph`, `graphSpec`, `openGraph` and the delegation in `main.js`.** Positions come from column and row with fixed box size and gaps (constants at the top of `graph.js`); hubs are a column to the right of the last ordinary column; `loose` wraps in a strip below. The content takes its natural size inside a scroll area; `graphSpec`'s `width`/`height` are that size capped at 0.9 of the app window where the size is known before opening, otherwise a fixed first size.

- [ ] **Step 6: Run.** `node --test 'tests/*.test.mjs'` → all pass. Then `./install.sh` → `herdr-app check` reports no errors.

- [ ] **Step 7: Commit.** `git commit -m "feat(graph): a window that draws a compose project's services and links"`

---

### Task 4: The button, the key, the docs

**Files:**
- Modify: `mods/container-corral/main.js` (`groupActions` near line 1089, `onKey` near line 919, the help list near line 1199)
- Modify: `tests/main.test.mjs`
- Modify: `RECIPE.md`, `README.md`, `CLAUDE.md`

**Interfaces:**
- Consumes: `openGraph(project, info)` from `graph.js`; `this.composeLocal`, `composeKey`.
- Produces: button id `ggraph-<project>`, tooltip `"Connectivity graph"`; key `g`; help entry `["g", "graph"]`.

- [ ] **Step 1: Write the failing tests** in `tests/main.test.mjs`:

```js
test("the graph button shows only when the project's compose files are here", async () => {
  // project "shop" with config_files label; state.files has the file → hover header → els.has("ggraph-shop")
  // same without the file in state.files → not present
});
test("the graph button opens the graph window and doesn't toggle the group", async () => {
  // click → state.overlays.at(-1) has key "corral-graph:shop", kind "window", no keep,
  // props.graph deep-equals { project: "shop", info: { dir, files, envFiles } }; group still open; cx.stopped > 0
});
test("g opens the graph for the selected header, or the selected container's project", async () => { /* both */ });
test("g does nothing for standalone containers or when the files aren't here", async () => { /* overlays unchanged */ });
test("the help lists g", async () => { /* texts include "graph" */ });
```

- [ ] **Step 2: Run to verify they fail.** `node --test tests/main.test.mjs` → FAIL: nothing clickable with id `ggraph-shop`.

- [ ] **Step 3: Implement** the button (first in the header's hover actions, no `confirmed()`), the `g` case, the help entry.

- [ ] **Step 4: Run.** `node --test 'tests/*.test.mjs'` → all pass. `./install.sh` → check passes.

- [ ] **Step 5: Look at it in Herdr** against a project with hubs: the picture reads at rest; hover a hub, a tag and a box; refresh; close; reopen lands where it was dropped; a stopped project still draws. Fix what is off.

- [ ] **Step 6: Update the docs.** `RECIPE.md`: the graph under What you see / How it behaves / Built from / Watch out (environment values never shown; hubs; the drawing finding from Task 3 Step 1) / Done when. `README.md`: a short section and the `g` key. `CLAUDE.md`: `graph.js` in "What this is", and an Architecture note covering `composeGraph`, the mention rule, `HUB_MIN`, the layout, the window key and props, the 4 s state poll. No new `preview.png`.

- [ ] **Step 7: Commit.** `git commit -m "feat: a connectivity graph for compose projects, from the header or g"`
