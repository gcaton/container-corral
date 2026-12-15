// A compose project's connectivity graph: which service depends on which,
// read from the compose config alone.

import { View, div, PathBuilder } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, window, checking, props, openOverlay, closeOverlay } from "herdr";
import { tint, dotColor, composeConfig, parsePs } from "./common.js";
import { openDashboard } from "./dashboard.js";

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// A name where a host goes: the whole value, or after "://", "@" or "=", and
// followed by a port, a separator or the end. So "/var/log/x" is not "log".
const mention = (n) => new RegExp(`(^|://|@|=\\s*(tcp:)?)${escapeRegExp(n)}(:\\d+|[,;/]|\\s*$)`, "i");

const names = (v) => (Array.isArray(v) ? v : Object.keys(v ?? {})).filter((x) => typeof x === "string");

// Environment values only (a list entry counts from after its first "=").
// They are searched for names and go no further than this file.
function envValues(env) {
  if (Array.isArray(env)) {
    return env.filter((x) => typeof x === "string" && x.includes("=")).map((x) => x.slice(x.indexOf("=") + 1));
  }
  return Object.values(env ?? {}).filter((x) => typeof x === "string");
}

// A compose config → { nodes: [{ name, aliases }], edges: [{ from, to, kind }] }.
// "depends": depends_on or links. "mentions": an environment value names the
// service (or its container_name, or a network alias) where a host goes.
export function composeGraph(config) {
  const services = config?.services ?? {};
  const nodes = Object.keys(services).sort().map((name) => {
    const s = services[name] ?? {};
    const aliases = Object.values(s.networks ?? {}).flatMap((n) => names(n?.aliases ?? []));
    if (typeof s.container_name === "string") aliases.push(s.container_name);
    return { name, aliases: [...new Set(aliases)].filter((a) => a !== name).sort() };
  });
  const known = new Set(nodes.map((n) => n.name));
  const edges = [];
  for (const { name } of nodes) {
    const s = services[name] ?? {};
    const declared = new Set([...names(s.depends_on), ...names(s.links).map((l) => l.split(":")[0])]);
    const values = envValues(s.environment);
    for (const other of nodes) {
      if (other.name === name) continue;
      if (declared.has(other.name) && known.has(other.name)) {
        edges.push({ from: name, to: other.name, kind: "depends" });
      } else if ([other.name, ...other.aliases].some((n) => { const re = mention(n); return values.some((v) => re.test(v)); })) {
        edges.push({ from: name, to: other.name, kind: "mentions" });
      }
    }
  }
  return { nodes, edges };
}

// A service this many others link to is a hub: tags on its users, not lines.
export const HUB_MIN = 6;
const ORDER_PASSES = 4;

const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// A graph → where everything goes, in columns and rows (no pixels):
// { hubs, columns, loose, edges, tags, uses, usedBy }. Dependants are on the
// left; a service's column is its longest path to one that links to nothing.
// Hubs are set apart and edges into them don't count for columns.
export function layoutGraph(graph, hubMin = HUB_MIN) {
  const all = graph.nodes.map((n) => n.name).sort(byName);
  const sorted = [...graph.edges].sort((a, b) => byName(a.from, b.from) || byName(a.to, b.to));
  const uses = Object.fromEntries(all.map((n) => [n, []]));
  const usedBy = Object.fromEntries(all.map((n) => [n, []]));
  for (const e of sorted) {
    uses[e.from].push(e.to);
    usedBy[e.to].push(e.from);
  }
  for (const n of all) usedBy[n].sort(byName);

  const hubs = all.filter((n) => usedBy[n].length >= hubMin)
    .sort((a, b) => usedBy[b].length - usedBy[a].length || byName(a, b))
    .map((name, row) => ({ name, count: usedBy[name].length, row }));
  const isHub = new Set(hubs.map((h) => h.name));
  const edges = sorted.map((e) => ({ ...e, hub: isHub.has(e.to) }));
  const tags = Object.fromEntries(all.map((n) => [n, []]));
  for (const h of hubs) {
    for (const e of edges) if (e.to === h.name) tags[e.from].push({ hub: h.name, kind: e.kind });
  }

  const loose = all.filter((n) => !isHub.has(n) && uses[n].length === 0 && usedBy[n].length === 0);
  const placed = all.filter((n) => !isHub.has(n) && !loose.includes(n));
  const inColumns = new Set(placed);
  // Ranking edges: between placed services only.
  const out = Object.fromEntries(placed.map((n) => [n, []]));
  for (const e of edges) if (inColumns.has(e.from) && inColumns.has(e.to)) out[e.from].push(e.to);

  // Longest path to a sink; an edge back to a service still being walked
  // closes a cycle and is left out.
  const rank = Object.create(null); // not {}: a service may be called "constructor"
  const walking = new Set();
  const kept = Object.fromEntries(placed.map((n) => [n, []]));
  const walk = (n) => {
    if (n in rank) return rank[n];
    walking.add(n);
    let r = 0;
    for (const m of out[n]) {
      if (walking.has(m)) continue;
      kept[n].push(m);
      r = Math.max(r, walk(m) + 1);
    }
    walking.delete(n);
    return (rank[n] = r);
  };
  for (const n of placed) walk(n);

  const depth = placed.reduce((d, n) => Math.max(d, rank[n]), -1);
  const columns = Array.from({ length: depth + 1 }, () => []);
  for (const n of placed) columns[depth - rank[n]].push(n);

  // Neighbours in the next column over, either side, by the edges kept.
  const right = kept;
  const left = Object.fromEntries(placed.map((n) => [n, []]));
  for (const n of placed) for (const m of kept[n]) left[m].push(n);
  // Services with no line to draw in the columns (only tags) go below the
  // ones that have, so the lines stay together.
  const bare = (n) => right[n].length === 0 && left[n].length === 0;
  for (let c = 0; c < columns.length; c++) columns[c] = [...columns[c].filter((n) => !bare(n)), ...columns[c].filter(bare)];
  const reorder = (col, other, links) => {
    const row = new Map(other.map((n, i) => [n, i]));
    const mean = (n) => {
      const rows = links[n].filter((m) => row.has(m)).map((m) => row.get(m));
      return rows.length ? rows.reduce((a, b) => a + b, 0) / rows.length : null;
    };
    const key = new Map(col.map((n) => [n, mean(n)]));
    // Services with no neighbour there keep their place among the rest.
    const movable = col.filter((n) => key.get(n) != null)
      .sort((a, b) => key.get(a) - key.get(b) || byName(a, b));
    let i = 0;
    return col.map((n) => (key.get(n) == null ? n : movable[i++]));
  };
  for (let pass = 0; pass < ORDER_PASSES; pass++) {
    if (pass % 2 === 0) {
      for (let c = columns.length - 2; c >= 0; c--) columns[c] = reorder(columns[c], columns[c + 1], right);
    } else {
      for (let c = 1; c < columns.length; c++) columns[c] = reorder(columns[c], columns[c - 1], left);
    }
  }

  return { hubs, columns, loose, edges, tags, uses, usedBy };
}

const POLL_MS = 4000;
const BOX_MIN = 168;
const BOX_H = 44;
const HUB_MIN_W = 150;
const COL_GAP = 76;
const ROW_GAP = 10;
const PAD = 18;
const LOOSE_GAP = 8;
const LOOSE_H = 28; // unlinked services: one line, out of the way
// Hub colors, in hub order; they repeat past the list (the tooltip names the hub).
const HUB_COLORS = ["working", "done", "blocked", "idle", "unknown"];

// The window, as big as its graph (`size`, from graphSize), or a usual size
// when compose couldn't be read (the window then says so).
export function graphSpec(project, info, size = null) {
  return { mod: "container-corral", kind: "window", key: `corral-graph:${project}`, width: size?.width ?? 760, height: size?.height ?? 420, props: { graph: { project, info } } };
}

const HEADER_H = 38;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// How big a window shows this config's whole graph: its canvas plus the
// header, at most a share of Herdr's window (`viewport`; unknown: 1500×900).
export function graphSize(config, viewport = null) {
  const p = place(layoutGraph(composeGraph(config)));
  const maxW = viewport ? Math.floor(viewport.width * 0.92) : 1500;
  const maxH = viewport ? Math.floor(viewport.height * 0.9) : 900;
  return { width: clamp(Math.ceil(p.width) + 2, 420, maxW), height: clamp(HEADER_H + Math.ceil(p.height) + 2, 200, maxH) };
}

// Reads the compose files first: a window can't change size once open, and
// the graph isn't known until then.
export async function openGraph(project, info, viewport = null) {
  let size = null;
  try {
    const r = await composeConfig(project, info);
    if (r.config) size = graphSize(r.config, viewport);
  } catch {
    // The window opens at the usual size and reports the trouble itself.
  }
  return openOverlay(graphSpec(project, info, size));
}

// Where everything is drawn, in pixels, from a layout's columns and rows.
// Text can't be measured here: 7px a character is a little over what 12px
// text takes, so a name that fits by this count fits on screen.
const CHAR_W = 7;
const BOX_MAX = 280;
const widthFor = (layout, names, min) => Math.min(BOX_MAX, Math.max(min, ...names.map((name) => {
  const tags = layout.tags[name]?.length ?? 0;
  return 18 + 7 + 6 + name.length * CHAR_W + (tags ? 6 + tags * 8 + (tags - 1) * 3 : 0);
})));

function place(layout) {
  const BOX_W = widthFor(layout, [...layout.columns.flat(), ...layout.loose], BOX_MIN);
  const HUB_W = widthFor(layout, layout.hubs.map((h) => h.name), HUB_MIN_W);
  const rows = Math.max(1, layout.hubs.length, ...layout.columns.map((c) => c.length));
  const bodyH = rows * BOX_H + (rows - 1) * ROW_GAP;
  const at = {};
  const top = (n) => PAD + (bodyH - (n * BOX_H + (n - 1) * ROW_GAP)) / 2;
  layout.columns.forEach((col, c) => col.forEach((name, r) => {
    at[name] = { x: PAD + c * (BOX_W + COL_GAP), y: top(col.length) + r * (BOX_H + ROW_GAP), w: BOX_W, h: BOX_H };
  }));
  const hubX = PAD + layout.columns.length * (BOX_W + COL_GAP) + (layout.columns.length ? COL_GAP / 2 : 0);
  layout.hubs.forEach((h, r) => {
    at[h.name] = { x: hubX, y: top(layout.hubs.length) + r * (BOX_H + ROW_GAP), w: HUB_W, h: BOX_H };
  });
  const linked = layout.columns.length + layout.hubs.length > 0;
  let width = linked ? (layout.hubs.length ? hubX + HUB_W : PAD + layout.columns.length * (BOX_W + COL_GAP) - COL_GAP) + PAD : 0;
  let height = linked ? PAD + bodyH + PAD : PAD;
  let looseY = null;
  if (layout.loose.length) {
    const per = Math.max(4, Math.floor((Math.max(width, 0) - 2 * PAD + LOOSE_GAP) / (BOX_W + LOOSE_GAP)));
    looseY = height + (linked ? 6 : 0);
    const y0 = looseY + 22;
    layout.loose.forEach((name, i) => {
      at[name] = { x: PAD + (i % per) * (BOX_W + LOOSE_GAP), y: y0 + Math.floor(i / per) * (LOOSE_H + LOOSE_GAP), w: BOX_W, h: LOOSE_H };
    });
    const lines = Math.ceil(layout.loose.length / per);
    width = Math.max(width, PAD * 2 + Math.min(per, layout.loose.length) * (BOX_W + LOOSE_GAP) - LOOSE_GAP);
    height = y0 + lines * (LOOSE_H + LOOSE_GAP) - LOOSE_GAP + PAD;
  }
  return { at, width, height, looseY };
}

// Worst first: what a service with several containers shows.
const STATE_RANK = ["dead", "exited", "restarting", "removing", "paused", "created", "running"];
const rankOf = (c) => {
  const i = STATE_RANK.indexOf(c.state);
  return c.state === "running" && c.health === "unhealthy" ? 2.5 : i < 0 ? 3.5 : i;
};

export class Graph extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.project = p.graph?.project;
    this.info = p.graph?.info;
    this.overlay = p.overlay ?? null;
    this.layout = null;
    this.placed = null;
    this.error = null;
    this.loading = false;
    this.containers = Object.create(null); // service → its containers
    this.stale = false; // the last docker ps failed
    // What the pointer is on. A tag sits inside its box, so both can be set:
    // the tag wins, and leaving it falls back to the box.
    this.over = { box: null, hub: null, tag: null };
    this.focus = cx.focus_handle();
    if (checking()) return;
    this.focus.focus();
    cx.timer.every(POLL_MS, (cx) => this.poll(cx));
    this.load(cx);
    this.poll(cx);
  }

  // Reads the compose files again (opening, and the refresh button).
  load(cx) {
    if (this.loading) return;
    this.loading = true;
    this.clearHover();
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await composeConfig(this.project, this.info);
      this.loading = false;
      this.layout = null;
      this.placed = null;
      this.clearHover();
      // Never compose's own words (r.error): its errors can quote the
      // environment value they choke on.
      this.error = r.config ? null
        : `docker compose couldn't read this project's files. Run "docker compose config" in ${this.info?.dir ?? "its folder"} to see why.`;
      if (r.config) {
        try {
          this.layout = this.build(r.config);
          this.placed = place(this.layout);
        } catch {
          this.layout = null;
          this.error = "Couldn't work out this project's graph.";
        }
      }
      cx.notify();
    });
  }

  build(config) {
    return layoutGraph(composeGraph(config));
  }

  // { tag: [service, hub] } | { hub } | { box } | null: what's highlighted.
  get hover() {
    const o = this.over;
    return o.tag ? { tag: o.tag } : o.hub ? { hub: o.hub } : o.box ? { box: o.box } : null;
  }

  clearHover() {
    this.over = { box: null, hub: null, tag: null };
  }

  // Container states; the compose files are not read here.
  poll(cx) {
    if (window()?.visible === false || this.polling) return;
    this.polling = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["ps", "-a", "--no-trunc", "--filter", `label=com.docker.compose.project=${this.project}`,
          "--format", "{{json .}}"], { timeout: 10000 });
        if (r.code !== 0) throw new Error("docker ps failed");
        const by = Object.create(null);
        for (const c of parsePs(r.stdout)) if (c.service) (by[c.service] ??= []).push(c);
        this.containers = by;
        this.stale = false;
      } catch {
        this.stale = true; // keep the last states, dimmed
      }
      this.polling = false;
      cx.notify();
    });
  }

  // The edges painted right now: every link between ordinary services, and a
  // hub's only while it (or one of its tags) is hovered.
  drawnEdges() {
    const l = this.layout;
    if (!l) return [];
    const h = this.hover ?? {};
    const out = [];
    for (const e of l.edges) {
      const viaHub = e.hub && (h.hub === e.to || (h.tag && h.tag[0] === e.from && h.tag[1] === e.to));
      if (e.hub && !viaHub) continue;
      const mine = h.box ?? h.hub;
      const lit = viaHub || (mine != null && (e.from === mine || e.to === mine));
      out.push({ from: e.from, to: e.to, kind: e.kind, lit });
    }
    return out;
  }

  // A hub's links while nothing of it is hovered: thin strands in its color,
  // so the picture shows everything that's wired without the lines taking over.
  strands() {
    const l = this.layout;
    if (!l) return [];
    const drawn = new Set(this.drawnEdges().map((e) => `${e.from}\n${e.to}`));
    return l.edges.filter((e) => e.hub && !drawn.has(`${e.from}\n${e.to}`)).map((e) => ({ from: e.from, to: e.to, kind: e.kind, faint: true }));
  }

  // Whether a service is part of what's hovered (itself, or a neighbour).
  litBox(name) {
    const h = this.hover;
    if (!h) return true;
    if (h.tag) return h.tag.includes(name);
    const mine = h.box ?? h.hub;
    return name === mine || this.layout.uses[mine]?.includes(name) || this.layout.usedBy[mine]?.includes(name);
  }

  // kind: "box" | "hub" | "tag". Leaving only clears what was left.
  setHover(kind, value, on, cx) {
    const same = JSON.stringify(this.over[kind]) === JSON.stringify(value);
    if (on) this.over[kind] = value;
    else if (same) this.over[kind] = null;
    cx.notify();
  }

  // The dots for the hubs a service uses, in its hub's color: filled for
  // "depends on", a ring for "mentions".
  tags(t, name) {
    return h_flex().flex_none().gap(3)
      .children(this.layout.tags[name].map((tag) => div().id(`gt-${name}-${tag.hub}`).w(8).h(8).rounded(1)
        .map((d) => (tag.kind === "depends" ? d.bg(this.hubColor(t, tag.hub)) : d.border_1().border_color(this.hubColor(t, tag.hub))))
        .tooltip(`${tag.kind === "depends" ? "depends on" : "mentions"} ${tag.hub}`)
        .on_hover((h, cx) => this.setHover("tag", [name, tag.hub], h, cx))));
  }

  close() {
    if (this.overlay != null) closeOverlay(this.overlay);
  }

  onKey(e, cx) {
    if (e.key === "escape") this.close();
    else if (e.key === "r" && !e.modifiers?.control) this.load(cx);
  }

  // One service's containers → the dot, the note beside the name and the
  // tooltip line.
  status(t, name) {
    const cs = [...(this.containers[name] ?? [])].sort((a, b) => rankOf(a) - rankOf(b));
    if (cs.length === 0) return { color: t.dim, line: "not created", ports: "", count: "", one: null };
    const worst = cs[0];
    const tally = {};
    for (const c of cs) tally[c.state] = (tally[c.state] ?? 0) + 1;
    const line = cs.length === 1 ? `${worst.state} · ${worst.status}`
      : `${cs.length} containers: ${Object.entries(tally).map(([s, n]) => `${n} ${s}`).join(", ")}`;
    const ports = [...new Set(cs.filter((c) => c.state === "running").flatMap((c) => c.ports.map((p) => p.host)))].join(" ");
    return { color: t[dotColor(worst)], line, ports, count: cs.length > 1 ? `×${cs.length}` : "", one: cs.length === 1 ? worst : null };
  }

  tip(name, line) {
    const l = this.layout;
    const kind = (to) => l.edges.find((e) => e.from === name && e.to === to)?.kind;
    const depends = l.uses[name].filter((to) => kind(to) === "depends");
    const mentions = l.uses[name].filter((to) => kind(to) === "mentions");
    return [name, line,
      depends.length ? `depends on: ${depends.join(", ")}` : null,
      mentions.length ? `mentions: ${mentions.join(", ")}` : null,
      l.usedBy[name].length ? `used by: ${l.usedBy[name].join(", ")}` : null,
    ].filter(Boolean).join("\n");
  }

  hubColor(t, hub) {
    const i = this.layout.hubs.findIndex((h) => h.name === hub);
    return t[HUB_COLORS[i % HUB_COLORS.length]];
  }

  box(t, name) {
    const p = this.placed.at[name];
    const s = this.status(t, name);
    const lit = this.litBox(name);
    const hovered = this.hover?.box === name;
    return h_flex().id(`gn-${name}`).absolute().left(p.x).top(p.y).w(p.w).h(p.h).px(8).gap(6).items_center()
      .rounded(6).bg(t.surface ?? t.chrome).border_1().border_color(hovered ? t.foreground : t.border)
      .when(!lit, (el) => el.opacity(0.3))
      .when(Boolean(s.one), (el) => el.cursor_pointer())
      .tooltip(this.tip(name, s.line))
      .on_hover((h, cx) => this.setHover("box", name, h, cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (s.one) cx.spawn(async () => { await openDashboard(s.one.name); });
      })
      .child(div().flex_none().w(7).h(7).rounded(4).bg(s.color).when(this.stale, (el) => el.opacity(0.4)))
      .child((p.h < BOX_H ? h_flex().gap(6).items_center() : v_flex()).flex_1().min_w(0)
        .child(h_flex().gap(4).items_center().min_w(0)
          .child(div().min_w(0).truncate().text_size(12).child(name))
          .when(Boolean(s.count), (el) => el.child(div().flex_none().text_size(10.5).text_color(t.muted).child(s.count))))
        .when(Boolean(s.ports), (el) => el.child(div().truncate().text_size(10).text_color(t.dim).child(s.ports))))
      .when(this.layout.tags[name].length > 0, (el) => el.child(this.tags(t, name)));
  }

  hub(t, h) {
    const p = this.placed.at[h.name];
    const s = this.status(t, h.name);
    const color = this.hubColor(t, h.name);
    const lit = this.litBox(h.name);
    return h_flex().id(`gh-${h.name}`).absolute().left(p.x).top(p.y).w(p.w).h(p.h).px(8).gap(6).items_center()
      .rounded(6).bg(tint(color, 0.1)).border_1().border_color(tint(color, this.hover?.hub === h.name ? 0.9 : 0.4))
      .when(!lit, (el) => el.opacity(0.3))
      .when(Boolean(s.one), (el) => el.cursor_pointer())
      .tooltip(`${this.tip(h.name, s.line)}\nHover to draw its links`)
      .on_hover((on, cx) => this.setHover("hub", h.name, on, cx))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (s.one) cx.spawn(async () => { await openDashboard(s.one.name); });
      })
      .child(div().flex_none().w(7).h(7).rounded(4).bg(s.color).when(this.stale, (el) => el.opacity(0.4)))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_size(12).text_color(color).child(h.name))
        .child(div().truncate().text_size(10).text_color(t.dim).child("used by")))
      .when(this.layout.tags[h.name].length > 0, (el) => el.child(this.tags(t, h.name)))
      .child(div().flex_none().text_size(20).font_semibold().text_color(color).child(String(h.count)));
  }

  // One edge: a curve between the facing sides of two boxes, with an
  // arrowhead at the target. Seen in the running app: a painted path's pixel
  // coordinates are relative to the element it is a child of (the canvas),
  // dash_array works on a stroke, and paths added before the boxes paint
  // beneath them, inside the scroll area too.
  edge(t, e) {
    const a = this.placed.at[e.from];
    const b = this.placed.at[e.to];
    if (!a || !b) return [];
    // A strand from the column beside the hubs is clear of every box; one
    // from further left passes behind boxes, so it is fainter.
    const near = b.x - (a.x + a.w) < COL_GAP * 2;
    const color = e.faint ? tint(this.hubColor(t, e.to), this.hover ? 0.07 : near ? 0.36 : 0.16)
      : e.lit ? (this.layout.hubs.some((h) => h.name === e.to) ? this.hubColor(t, e.to) : t.foreground)
        : tint(t.foreground, this.hover ? 0.12 : 0.5);
    const y1 = a.y + a.h / 2;
    const y2 = b.y + b.h / 2;
    let x1, x2, c1, c2, dir;
    if (b.x > a.x) { // the usual way: left to right
      x1 = a.x + a.w; x2 = b.x; dir = 1;
      const d = Math.max(24, (x2 - x1) / 2);
      c1 = x1 + d; c2 = x2 - d;
    } else if (b.x < a.x) { // back to an earlier column
      x1 = a.x; x2 = b.x + b.w; dir = -1;
      const d = Math.max(24, (x1 - x2) / 2);
      c1 = x1 - d; c2 = x2 + d;
    } else { // same column: out and round on the right
      x1 = a.x + a.w; x2 = b.x + b.w; dir = -1;
      c1 = x1 + 36; c2 = x2 + 36;
    }
    const tipX = x2 - dir * 1;
    let line = PathBuilder.stroke(e.faint ? 1 : e.lit ? 1.6 : 1.25).move_to(x1, y1).cubic_bezier_to(tipX - dir * 5, y2, c1, y1, c2, y2);
    if (e.kind === "mentions") line = line.dash_array([4, 3]);
    const head = PathBuilder.fill().add_polygon([[tipX, y2], [tipX - dir * 7, y2 - 3.5], [tipX - dir * 7, y2 + 3.5]], true);
    // paint_path is the app window's (globalThis.window), not the Context's.
    const paint = (path) => globalThis.window.paint_path(path, color);
    return e.faint ? [paint(line.build())] : [paint(line.build()), paint(head.build())];
  }

  control(t, id, label, tip, onClick) {
    return div().id(id).flex_none().px(8).py(2).rounded(5).text_size(11.5).text_color(t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  render(_cx) {
    const t = theme();
    const l = this.layout;
    const count = l ? l.hubs.length + l.loose.length + l.columns.reduce((n, c) => n + c.length, 0) : 0;
    const summary = l ? `${count} service${count === 1 ? "" : "s"}, ${l.edges.length} link${l.edges.length === 1 ? "" : "s"}` : "";
    const dash = (w) => div().flex_none().w(w).h(1).bg(t.muted);
    const swatch = (dashed) => (dashed ? h_flex().flex_none().gap(3).child(dash(4)).child(dash(4)).child(dash(4)) : dash(18));
    const header = h_flex().flex_none().px(12).py(8).gap(10).items_center().border_b_1().border_color(t.border)
      .child(div().flex_none().text_size(13).font_semibold().child(this.project ?? ""))
      .when(Boolean(summary), (el) => el.child(div().flex_none().text_size(11.5).text_color(t.muted).child(summary)))
      .child(div().flex_1())
      .when(Boolean(l) && l.edges.length > 0, (el) => el
        .child(h_flex().flex_none().gap(5).items_center().text_size(11).text_color(t.dim).child(swatch(false)).child("depends on"))
        .child(h_flex().flex_none().gap(5).items_center().text_size(11).text_color(t.dim).child(swatch(true)).child("mentioned in config")))
      .child(this.control(t, "g-refresh", this.loading ? "…" : "↻", "Read the compose files again (r)", (cx) => this.load(cx)))
      .child(this.control(t, "g-close", "✕", "Close (esc)", () => this.close()));

    const note = (text, color) => div().p(16).text_size(12).text_color(color ?? t.muted).child(text);
    let body;
    if (this.error) body = note(this.error, t.blocked);
    else if (!l) body = note(this.loading ? "Reading the compose files…" : "");
    else if (count === 0) body = note("No services in this project's compose files.");
    else {
      const p = this.placed;
      const canvas = div().relative().flex_none().w(p.width).h(p.height)
        .children(this.strands().flatMap((e) => this.edge(t, e)))
        .children(this.drawnEdges().flatMap((e) => this.edge(t, e)))
        .when(p.looseY != null && l.columns.length + l.hubs.length > 0, (el) => el.child(div().absolute().left(PAD).top(p.looseY)
          .text_size(10.5).text_color(t.dim).child("not linked")))
        .children(l.columns.flat().map((name) => this.box(t, name)))
        .children(l.loose.map((name) => this.box(t, name)))
        .children(l.hubs.map((h) => this.hub(t, h)));
      body = v_flex()
        .when(l.edges.length === 0, (el) => el.child(note("No links are declared in this project's compose files.")))
        .child(canvas);
    }
    return v_flex().id("graph-root").size_full().bg(t.chrome).text_color(t.foreground)
      .track_focus(this.focus)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(header)
      .child(div().id("graph-body").flex_1().min_h(0).overflow_scrollbar().child(body));
  }
}
