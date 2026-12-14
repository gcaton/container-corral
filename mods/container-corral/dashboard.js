// The container dashboard: a floating window per container, with a live header
// (this mod, given `dashboard` in its props) over a real terminal that shows
// the chosen tab: logs, shell, processes or inspect.
//
// Each tab runs in a terminal of its own, started without a Herdr tab and
// found again by name, so nothing about them lives in the header (Herdr
// rebuilds the header on every tab switch). Each terminal runs a wrapper that
// never ends by itself; it ends its process group once the header's heartbeat
// file goes stale, so a window closed any way leaves nothing running.

import { appHome, exec, hc, notify, openOverlay, closeOverlay } from "herdr";
import { errText } from "./common.js";

export const TABS = ["logs", "shell", "top", "inspect"];
export const HEADER_PX = 150;
export const TAB_LABEL = { logs: "Logs", shell: "Shell", top: "Processes", inspect: "Inspect" };

// FNV-1a, 32-bit, over UTF-16 code units: 8 hex chars.
export function hashName(name) {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

// hc names are 1-32 chars of a-z 0-9 - _; container names can be longer.
export function termName(name, tab) {
  return `corral-${hashName(name)}-${tab}`;
}

export function heartbeatPath(name) {
  return `${appHome()}/cache/container-corral/${hashName(name)}.alive`;
}

// Run as `sh -c <script> sh <heartbeat file> <container name>`.
// CORRAL_STALE and CORRAL_TICK exist for the tests.
const PRELUDE = `hb=$1; name=$2
stale=\${CORRAL_STALE:-20}; tick=\${CORRAL_TICK:-3}
mtime() { stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null; }
alive() { m=$(mtime "$hb") && [ $(( $(date +%s) - m )) -lt "$stale" ]; }
( while sleep "$tick"; do alive || kill -TERM 0; done ) &
running() { [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" = true ]; }
dim() { printf '\\033[2m%s\\033[0m\\n' "$1"; }
`;

const BODY = {
  // Follows the logs; when the container stops (or is removed, or is being
  // recreated) waits for one with this name to run, then follows from then on.
  logs: `since=
while :; do
  if docker inspect "$name" >/dev/null 2>&1; then
    docker logs -f --tail 300 \${since:+--since "$since"} "$name"
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  fi
  dim "— container stopped, waiting for it to start —"
  until running; do sleep "$tick"; done
done
`,
  shell: `while :; do
  if running; then
    docker exec -it "$name" sh -c 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'
    dim "— shell ended. Press Enter for a new one —"
  else
    dim "— container isn't running. Press Enter to try again —"
  fi
  read _
done
`,
  top: `while :; do clear; docker top "$name" 2>&1; sleep 2; done
`,
  inspect: `while :; do
  docker inspect "$name" 2>&1 | \${PAGER:-less}
  dim "— press Enter to show it again —"
  read _
done
`,
};

export function wrapperScript(tab) {
  return PRELUDE + BODY[tab];
}

// Terminals Herdr still runs, or [] when hc can't say.
async function liveTerminals() {
  try {
    const r = await hc(["ls", "--json"]);
    if (r.code !== 0) return [];
    return (JSON.parse(r.stdout).terminals ?? []).filter((t) => t.state === "live");
  } catch {
    return [];
  }
}

// The address of the terminal showing this container's tab, started if it
// isn't running yet; null (after telling the user) when it can't start.
export async function ensureTerminal(name, tab) {
  const want = termName(name, tab);
  const found = (await liveTerminals()).find((t) => t.name === want);
  if (found) return found.address;
  let r = null;
  let err = null;
  try {
    r = await hc(["run", "--bg", "--json", "--no-parent", "--rm", "--name", want, "--",
      "sh", "-c", wrapperScript(tab), "sh", heartbeatPath(name), name]);
    if (r.code === 0) return JSON.parse(r.stdout).address;
  } catch (e) {
    err = e;
  }
  notify({ title: `Couldn't open ${TAB_LABEL[tab]}`, body: errText(r, err), level: "error" });
  return null;
}

// Marks this container's dashboard as open: its wrappers end once this file
// is older than 20 s.
const madeDirs = new Set();
export async function beat(name) {
  const file = heartbeatPath(name);
  const dir = file.slice(0, file.lastIndexOf("/"));
  try {
    if (!madeDirs.has(dir)) {
      await exec("mkdir", ["-p", dir]);
      madeDirs.add(dir);
    }
    await exec("touch", [file]);
  } catch {
    // The wrappers end without a heartbeat; nothing better to do here.
  }
}

export function dashboardSpec(name, tab, address) {
  return {
    kind: "window",
    key: `corral:${name}`,
    width: 760,
    height: 520,
    layout: {
      type: "column",
      children: [
        { type: "block", size: { px: HEADER_PX }, content: { mod: "container-corral", props: { dashboard: name, tab } } },
        { type: "block", content: { terminal: address } },
      ],
    },
  };
}

// Opens (or switches) this container's window to a tab; its overlay id, or null.
export async function openDashboard(name, tab = "logs") {
  await beat(name); // before the wrapper's first check
  const address = await ensureTerminal(name, tab);
  if (!address) return null;
  return openOverlay(dashboardSpec(name, tab, address));
}

export async function closeDashboard(name, overlayId) {
  try {
    await exec("rm", ["-f", heartbeatPath(name)]);
  } catch {
    // The wrappers still end once the file is stale.
  }
  const prefix = `corral-${hashName(name)}-`;
  for (const t of await liveTerminals()) {
    if (t.name?.startsWith(prefix)) {
      try { await hc(["kill", t.address]); } catch { /* ends with its heartbeat */ }
    }
  }
  if (overlayId) closeOverlay(overlayId);
}
