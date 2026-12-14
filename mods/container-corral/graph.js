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
