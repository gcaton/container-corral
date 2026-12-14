// Helpers shared by the panel (main.js) and the dashboard (dashboard.js).

import { exec, readTextFile } from "herdr";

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

// A theme color made translucent: `#rrggbb` (or `#rgb`) plus an alpha, so a
// tint follows the theme. Anything else (a color that already has alpha) as is.
export function tint(color, alpha) {
  let c = String(color);
  if (/^#[0-9a-f]{3}$/i.test(c)) c = "#" + [...c.slice(1)].map((x) => x + x).join("");
  if (!/^#[0-9a-f]{6}$/i.test(c)) return c;
  return c + Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, "0");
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

// `docker compose` with a project's own files, as compose labels record them:
// info is { dir, files, envFiles }.
export function composeBase(project, info) {
  return ["docker", "compose", "-p", project, "--project-directory", info.dir,
    ...info.files.flatMap((f) => ["-f", f]),
    ...info.envFiles.flatMap((f) => ["--env-file", f])];
}

// Runs "$@" in a tab that stays open, with the outcome, until Enter.
export const TAB_SCRIPT = '"$@"; s=$?; echo; [ $s -eq 0 ] && echo "Done." || echo "Failed (exit $s)."; echo "Press Enter to close."; read _';

// Whether every file exists on this machine (compose ran here, not on a remote host).
export async function filesHere(files) {
  if (files.length === 0) return false;
  for (const f of files) {
    try {
      if ((await readTextFile(f)) == null) return false;
    } catch {
      return false;
    }
  }
  return true;
}

// A project's resolved compose config (every profile, so profile-only
// services are in it): { config }, or { error } with what went wrong.
export async function composeConfig(project, info) {
  try {
    const [cmd, ...args] = composeBase(project, info);
    const r = await exec(cmd, [...args, "--profile", "*", "config", "--format", "json"], { timeout: 30000 });
    if (r.code !== 0) return { error: errText(r) };
    return { config: JSON.parse(r.stdout) };
  } catch (e) {
    return { error: errText(null, e) };
  }
}

// Each service compose knows → whether it's built from a Dockerfile; null
// when compose can't say.
export async function composeBuilds(project, info) {
  const { config } = await composeConfig(project, info);
  if (!config) return null;
  return new Map(Object.entries(config.services ?? {}).map(([name, s]) => [name, Boolean(s?.build)]));
}

// The tab that rebuilds (or, for an image service, pulls) one service and
// recreates its container, leaving the services it depends on alone.
export function rebuildTab(project, info, service, build) {
  const how = build ? ["--build"] : ["--pull", "always"];
  return {
    name: `${build ? "rebuild" : "pull & recreate"}: ${service}`,
    folder: info.dir,
    argv: ["sh", "-c", TAB_SCRIPT, "sh", ...composeBase(project, info), "up", "-d", ...how, "--force-recreate", "--no-deps", service],
  };
}

export function rebuildTip(build, service) {
  return build
    ? `Rebuild: build ${service}'s image and recreate its container (compose up --build --force-recreate --no-deps)`
    : `Pull & recreate: pull ${service}'s image and recreate its container (compose up --pull always --force-recreate --no-deps)`;
}

// The group of containers with no compose project.
export const NO_PROJECT = "\u0000standalone";

// `docker ps` joins labels with commas, and some values (compose's
// config_files, depends_on) are comma lists themselves: a piece without "="
// continues the previous value.
function parseLabels(text) {
  const labels = {};
  let last = null;
  for (const pair of (text ?? "").split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) {
      last = pair.slice(0, i);
      labels[last] = pair.slice(i + 1);
    } else if (last) {
      labels[last] += `,${pair}`;
    }
  }
  return labels;
}

// "Up 2 minutes (unhealthy)" → "unhealthy"; null when there's no healthcheck.
function parseHealth(status) {
  const m = /\((healthy|unhealthy|health: starting)\)/.exec(status ?? "");
  return m ? (m[1] === "health: starting" ? "starting" : m[1]) : null;
}

// "Exited (137) 3 seconds ago" → "137"
function exitCode(status) {
  return /Exited \((\d+)\)/.exec(status ?? "")?.[1] ?? null;
}

function splitList(text) {
  return (text ?? "").split(",").filter(Boolean);
}

// `docker ps --format '{{json .}}'` output → containers.
export function parsePs(stdout) {
  return stdout
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const c = JSON.parse(line);
      const labels = parseLabels(c.Labels);
      return {
        id: c.ID,
        name: c.Names,
        image: c.Image,
        state: c.State,
        status: c.Status,
        ports: parsePorts(c.Ports),
        health: parseHealth(c.Status),
        code: exitCode(c.Status),
        project: labels["com.docker.compose.project"] ?? NO_PROJECT,
        service: labels["com.docker.compose.service"],
        // Where compose ran from, so `up`/`pull`/`down` can find the files.
        compose: labels["com.docker.compose.project.working_dir"] ? {
          dir: labels["com.docker.compose.project.working_dir"],
          files: splitList(labels["com.docker.compose.project.config_files"]),
          envFiles: splitList(labels["com.docker.compose.project.environment_file"]),
        } : null,
      };
    });
}
