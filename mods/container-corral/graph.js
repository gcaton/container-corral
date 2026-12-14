// A compose project's connectivity graph: which service depends on which,
// read from the compose config alone.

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
  const rank = {};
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
