# Compose connectivity graph: design

## Intent

Show how the services of a compose project are connected: which service
depends on which. The user wants to see the structure of a project at a
glance ("how things are connected"), not measure traffic.

A graph button on a compose project's header in the panel opens a window
with the project's services as boxes and lines between the ones that are
declared to talk to each other.

## Goals

- One click from a project header to a readable picture of the project.
- The picture comes from the compose files, so it is the same whether the
  project is running, partly running or stopped.
- Readable for a real project: the reference case is 28 services and 43
  `depends_on` links, where `db`, `log` and `rabbitmq` are each a
  dependency of about a dozen services.
- Each box also shows the live state of its container(s).

## Non-goals

- Network traffic, bytes, rates or live connections. (Considered and
  dropped: docker has no per-pair numbers without root, and a snapshot of
  open sockets misses idle links.)
- Links between different compose projects, or to things outside docker.
- The "standalone" group (no compose project, so no compose file).
- Editing anything. The only actions are open a container's dashboard,
  refresh, close.
- Dragging boxes around or saving a layout.

## Anti-goals

- A hairball. If the reference project is not readable, this has failed
  even if every line is correct.
- Showing or storing environment values. They are read to look for
  service names and nothing else; no value reaches the screen, a tooltip,
  a log, `localStorage` or a notification.
- Implying a line means traffic. Wording is "depends on" / "mentions",
  never "talks to" or "traffic".

## Constraints

- Herdr mod: no build step, no dependencies. The layout algorithm is
  written here, in plain JS.
- The mod's existing rule for compose actions applies: the button is only
  offered when the project's compose files are readable on this machine
  (the header's `info` is only the compose labels and exists for remote
  projects too; the gate is `info && this.composeLocal[composeKey(project,
  info)]`, the flag `filesHere` fills in).
- Drawing uses Herdr's `PathBuilder` (`stroke(width)`, `move_to`,
  `cubic_bezier_to`, `dash_array`, `build()`) painted with
  `cx.paint_path(path, color)`, with boxes as ordinary absolutely
  positioned elements. Path coordinates are pixels or a percentage of the
  painted bounds. The tests cannot check any of this; `herdr-app check`
  and the running app can.
- `props()` is the only way state reaches the window's view.

## Approaches

1. **Compose only (chosen).** Lines from the compose config. Works for
   stopped projects, costs one `compose config` call, never touches the
   containers. Chosen by the user: they want structure, not traffic.
2. **Compose plus a live check.** The same graph, with lines brightened
   where `docker exec <c> cat /proc/net/tcp` shows an open connection, and
   undeclared links added. An `exec` into every container per refresh and
   about twice the work. Left out; nothing here should make it hard to add
   later (keep "where edges come from" separate from layout and drawing).
3. **Live snapshot only.** Dropped: misses idle links, shows nothing for a
   stopped project.

## Decided with the user

- Source of the graph: the compose config only.
- Opened by a graph button on the project header. The header click keeps
  toggling collapse.
- Hubs are shown as tags, not lines (see Hubs). The alternative, every
  line always drawn with hover to dim the rest, was turned down: at rest
  the reference project would be a fan of 35 lines into three boxes.
  The picture has to read at rest; hover is an extra.

## The design (the rest is my call, open to correction)

### Opening

- A button in the header's hover actions (`groupActions`), shown only when
  the project's compose files are here (the gate under Constraints). Tooltip "Connectivity graph". It does not
  go through `confirmed()`: it changes nothing.
- The `g` key does the same, under the same gate, for the selected header
  or for the project of the selected container. It is listed in the `?` help.
- It opens an `openOverlay` window, `kind: "window"`, key
  `corral-graph:<project>` (so reopening replaces it in place and it
  remembers where it was dropped), holding the `container-corral` mod with
  props `{ graph: { project, info } }`, where `info` is the header's
  `{ dir, files, envFiles }`. `main.js` delegates to a `Graph` view from a
  new `graph.js` when `props().graph` is set, the same way it delegates to
  `Dashboard`.
- No `keep`: the window does not come back after a restart.

### Where nodes and edges come from

One call when the window opens, and again on its refresh button:
`composeBase(project, info)` + `--profile '*' config --format json` (the
call `composeBuilds` already makes; share the exec).

- **Node**: every service in `services`.
- **Solid edge** `A → B`: `B` is in `A.depends_on`, or in `A.links`
  (strip a `:alias`).
- **Dashed edge** `A → B`: no solid edge, and one of `A`'s string
  `environment` values has `B`'s service name, a `container_name` of `B`,
  or a network alias of `B` where a host goes: the name is the whole
  value, or follows `://`, `@` or `=`, and is followed by `:<port>`, `,`,
  `;`, `/` or the end of the value. Case-insensitive. So
  `http://log:5341`, `Server=db,1433;…` and `amqp://u:p@rabbitmq` count,
  and `/var/log/app.log` or `/data/db` do not. This catches connection
  strings and URLs for services that never declared `depends_on`. It can
  still be wrong, which is why it is drawn differently and labelled
  "mentioned in config". The rule is authoritative, not the counts below.
- Networks add no edges. Sharing a network only means two services could
  talk; in the reference project all 28 share one.

Run against the reference project, this rule gives 43 solid edges and 1
dashed one, with 8 services unconnected. Services used by others: `log`
13, `db` 12, `rabbitmq` 10, `reference-api` 3, five more with 1 each.

The reference project is the user's own and its names stay out of the
repo. The layout test fixture is a made-up config of the same shape (28
services with demo names, the same in-degrees, 8 unlinked).

### Hubs

A service that `HUB_MIN` (6) or more others have an edge to is a hub. In
the reference project that is `log`, `db` and `rabbitmq`, which take 35 of
the 43 solid edges and leave 8 drawn.

- A hub's incoming edges are not drawn at rest. Each service that uses it
  carries a small tag in the hub's colour instead (a dot; tooltip
  "depends on db", or "mentions db" for a dashed one).
- Hubs are taken out of the columns and stacked in their own column at the
  far right, each with its colour and its count ("db · 12").
- Hub colours are a fixed short list of theme colours used in hub order
  (most used first, then by name); if there are more hubs than colours
  they repeat, and the tooltip still names the hub.
- Hovering a hub draws its edges and highlights its users; hovering a tag
  does the same for that one edge.
- A hub's own outgoing edges, if it has any, are drawn as normal from the
  hub column.
- Columns, ordering and the "not linked" strip are worked out on the graph
  without edges into hubs. A service whose only edges go to hubs is not
  "not linked": it sits in the rightmost ordinary column with its tags.
- A project below the threshold has no hubs and draws every edge.

### Layout

Left to right, dependants on the left, the things depended on at the
right:

```
 clients-web ──► clients-api ●●● ──┬─► reference-api ●●●     ● db · 12
 search-web  ──► search-api  ●●●   │                         ● log · 13
                 jobs-api    ●●● ──┘                         ● rabbitmq · 10

 not linked:  forage-web   smtp   ngrok   dev-landing   …
```

- A service's column is its longest path to a service with no outgoing
  edges (those are the rightmost column). Edges that would close a cycle
  (possible only through dashed edges) are ignored when ranking, and still
  drawn.
- Within a column, order rows to keep lines short: a few passes of the
  usual "sort by the average row of your neighbours in the next column",
  starting from alphabetical. Deterministic: same input, same picture.
- Services with no edges at all go in a wrapped "not linked" strip below
  the graph, alphabetical, not in the columns.
- Edges are cubic curves from the right edge of the source box to the left
  edge of the target box, with a small arrowhead at the target. An edge
  that skips columns just curves across; no dummy nodes or routing.
- Fixed box size (name truncated with the full name in the tooltip). The
  window takes the size of the graph up to a share of the app window
  (about 0.9), and scrolls beyond that.

### What a box shows

- The service name.
- A state dot using the panel's `STATE_COLOR`/`dotColor` for the service's
  container, matched by the `com.docker.compose.project` and `.service`
  labels. No container: dim, tooltip "not created". Several containers
  (scaled service): `×N` and the worst state.
- Published ports, as the panel shows them (`parsePorts`), when running.
- Live state comes from the window's own
  `docker ps -a --filter label=com.docker.compose.project=<project>` every
  4 s, skipped while the app window is hidden. The compose config is not
  re-read on that timer.

### Interaction

- Hovering a box highlights it, its edges and its direct neighbours, and
  dims everything else (for a hub, see Hubs). The tooltip lists "depends on: …" and "used
  by: …" (and "mentions: …" for dashed).
- Clicking a box opens that container's dashboard (`openDashboard(name)`),
  when it has exactly one container; otherwise the click does nothing.
- Header row of the window: project name, counts ("28 services, 44
  links"), a small legend (solid "depends on", dashed "mentioned in
  config"), refresh, close. Controls stop mouse-down propagation so they
  don't drag the window; the rest of the window drags it.
- Esc or ✕ closes (`closeOverlay(props().overlay)`).

### When things go wrong

- `compose config` fails or isn't JSON: the window shows the error text
  (`errText`) and the refresh button; no notification.
- A project with one service, or no edges: the boxes alone, with a line
  saying no links are declared.
- `docker ps` failing leaves the last known states and dims the dots; the
  graph itself stays.

### Code shape

- `graph.js`: pure functions `composeGraph(config)` → `{ nodes, edges }`
  and `layoutGraph(graph)` → positions and size, plus the `Graph` view and
  `openGraph(project, info)`.
- `common.js`: the shared `compose config` exec.
- `main.js`: the button, the key, the help line, the delegation.

### Order of work

First a throwaway check that a stroked, dashed cubic path painted with
`cx.paint_path` lands where expected next to absolutely positioned boxes
in the real runtime (`herdr-app check`, then by eye). If curves can't be
placed reliably, fall back to right-angled lines made of thin `div`s; the
graph and layout code don't change.

### Tests and docs

- Tests (Node, stubs): `composeGraph` on a config with `depends_on` in
  both list and map form, `links`, env mentions, a name that is a
  substring of another (`search` / `search-api`), profile-only services,
  no services; `layoutGraph` on a chain, a hub at and just under the threshold (tags, no edges at
  rest, its users not counted as unlinked), a cycle through dashed
  edges and unlinked services, and that it is deterministic; the button
  appears only with `info`; clicking it and `g` open the overlay with the
  right key and props; hover highlights; a failed config shows the error;
  no environment value appears in any rendered text or tooltip. The stub
  gains `PathBuilder` and `paint_path`.
- `RECIPE.md`, README and CLAUDE.md describe the graph. No new
  `preview.png`: the panel's look changes by one hover button.

## Left to the builder

- The button's glyph, box size, spacing, colours of lines and highlight
  (from `theme()`), the exact number of ordering passes.
- How the scroll area and the painted layer are nested, as the runtime
  allows.
- Whether the arrowhead is a filled path or a text glyph.
