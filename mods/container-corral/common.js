// Helpers shared by the panel (main.js) and the dashboard (dashboard.js).

// docker's State → a theme status color.
export const STATE_COLOR = {
  running: "done",
  restarting: "working",
  paused: "working",
  created: "idle",
  exited: "dim",
  removing: "working",
  dead: "blocked",
};

// "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp"
// → [{ ip: "0.0.0.0", host: "8080", label: "8080→80", tcp: true }, …]
export function parsePorts(text) {
  const seen = new Map();
  for (const part of (text ?? "").split(",")) {
    const m = /^\s*(?:(.*):)?(\d+)(?:-(\d+))?->(\d+)(?:-(\d+))?\/(tcp|udp|sctp)\s*$/.exec(part);
    if (!m) continue; // exposed but not published, e.g. "80/tcp"
    const [, ip, h1, h2, c1, c2, proto] = m;
    const tcp = proto === "tcp";
    const range = `${h2 ? `${h1}-${h2}` : h1}→${c2 ? `${c1}-${c2}` : c1}`;
    const label = tcp ? range : `${range}/${proto}`;
    const tls = c1 === "443" || c1 === "8443";
    if (!seen.has(label)) seen.set(label, { ip: ip ?? "", host: h1, label, tcp, tls });
  }
  return [...seen.values()];
}

// The host part of a docker endpoint, or null when the daemon is on this machine.
// "ssh://me@box:22" → "box", "tcp://10.0.0.5:2376" → "10.0.0.5", "unix:///…" → null
export function remoteHost(endpoint) {
  const m = /^(?:ssh|tcp|https?):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)/.exec(endpoint ?? "");
  if (!m || m[1] === "localhost" || m[1] === "127.0.0.1" || m[1] === "[::1]") return null;
  return m[1];
}

// Dot color: health overrides plain "running" when a healthcheck exists.
export function dotColor(c) {
  if (c.state === "running" && c.health === "unhealthy") return "blocked";
  if (c.state === "running" && c.health === "starting") return "working";
  return STATE_COLOR[c.state] ?? "unknown";
}

export function loadJSON(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

export function errText(r, e) {
  return e ? String(e?.message ?? e) : r.stderr.trim() || `exited with ${r.code}`;
}

// Where a published port is reachable from here; null when it isn't. `host` is
// the remote docker host (remoteHost), or null for a local daemon.
export function portUrl(p, host) {
  const any = !p.ip || p.ip === "0.0.0.0" || p.ip === "::" || p.ip === "[::]";
  const loopback = /^(127\.|::1$|\[::1\]$|localhost$)/.test(p.ip);
  let name;
  if (host) {
    if (loopback) return null; // bound to the remote machine's loopback
    name = any ? host : p.ip;
  } else {
    name = any || loopback ? "localhost" : p.ip;
  }
  return `${p.tls ? "https" : "http"}://${name}:${p.host}`;
}
