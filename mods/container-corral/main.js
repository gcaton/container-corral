// Docker containers: a live list of this computer's containers, grouped by
// compose project, with start/stop, restart, logs and shell actions.
// Talks to whatever the current docker context points at (`docker context use`).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { exec, theme, run, notify, window, checking, nextCommand, props } from "herdr";
import { STATE_COLOR, tint, parsePorts, remoteHost, dotColor, loadJSON, errText, portUrl, composeBase, TAB_SCRIPT, filesHere, composeBuilds, rebuildTab, rebuildTip } from "./common.js";
import { Dashboard, openDashboard as openDashboardWindow } from "./dashboard.js";

const POLL_MS = 4000;
const STATS_MS = 10000;
const DF_MS = 60000;
// Herdr stops calling render() for a hidden layout block but keeps the view
// and its timers alive. Not drawn for this long means hidden: poll nothing.
const HIDDEN_MS = 3 * POLL_MS;
// An exit within this long of our own stop/restart is expected, not a crash.
const EXPECTED_EXIT_MS = 30000;
const EVENTS_OVERLAP_S = 30;
// The daemon keeps only a few hundred events, so after a gap longer than
// this (the window was hidden, docker was down) exits are found by comparing
// container lists instead.
const EVENTS_GAP_S = 60;
// A second unrequested exit of one container within LOOP_WINDOW_MS means it
// keeps crashing: reported once, then muted for LOOP_MUTE_MS. The window is
// long because docker's restart backoff resets after 10 s of uptime, so a
// slow loop exits only every half minute or so.
const LOOP_COUNT = 2;
const LOOP_WINDOW_MS = 600000;
const LOOP_MUTE_MS = 900000;
// `docker stop`, compose down and compose recreate send a "stop" event next
// to the "die": an exit that close to one was asked for, wherever from.
const STOP_GRACE_MS = 15000;
const CONFIRM_MS = 3000;
// One failed poll (a timeout, a busy daemon) keeps the list, marked stale;
// this many in a row, or none ever loaded, shows the error instead.
const STALE_FAILS = 3;
// Exits seen within this long of each other become one notification.
const EXIT_BATCH_MS = 10000;
// ...but a batch is never held longer than this.
const EXIT_MAX_WAIT_MS = 30000;
const NO_PROJECT = "\u0000standalone";
// A group header's key in `selected`: no container id starts like this.
const groupKey = (name) => `\u0001${name}`;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];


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

// docker's "Up About a minute (health: starting)" → "Up 1 min (starting)":
// the units the dashboard's status uses.
function shortStatus(status) {
  return (status ?? "")
    .replace(/Less than a second/i, "1 s")
    .replace(/About a minute/i, "1 min")
    .replace(/About an hour/i, "1 h")
    .replace(/(\d+) seconds?/, "$1 s")
    .replace(/(\d+) minutes?/, "$1 min")
    .replace(/(\d+) hours?/, "$1 h")
    .replace("(health: starting)", "(starting)");
}

// What an exit code usually means; null when it says nothing useful.
function exitHint(code, oom) {
  switch (code) {
    case "137": return oom ? "out of memory" : "killed";
    case "139": return "segfault";
    case "143": return "SIGTERM";
    case "134": return "aborted";
    case "130": return "interrupted";
    case "127": return "command not found";
    case "126": return "not executable";
    default: return null;
  }
}

function describeCode(code, oom) {
  const hint = exitHint(code, oom);
  return hint ? `${code}, ${hint}` : code;
}

// Needs a look: unhealthy, restarting, dead, or exited with an error.
// 143 is what `docker stop` leaves behind, and so is 137 when the process
// ignored SIGTERM, so 137 counts only when it was an out-of-memory kill.
function isProblem(c, oom = false) {
  if (c.state === "restarting" || c.state === "dead") return true;
  if (c.state === "running") return c.health === "unhealthy";
  if (c.state !== "exited" || c.code == null) return false;
  if (c.code === "137") return oom;
  return c.code !== "0" && c.code !== "143";
}

// 4000 → "4 s", 180000 → "3 min"
function span(ms) {
  return ms < 60000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60000)} min`;
}

function splitList(text) {
  return (text ?? "").split(",").filter(Boolean);
}


function parse(stdout) {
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

// `docker stats` lines → { [name]: "0.4% · 12.3MiB" }
function parseStats(stdout) {
  const stats = {};
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const s = JSON.parse(line);
      const mem = (s.MemUsage ?? "").split(" / ")[0];
      stats[s.Name] = [s.CPUPerc, mem].filter(Boolean).join(" · ");
    } catch {
      // a half-written line; the next poll will have it
    }
  }
  return stats;
}

// `docker system df` → { Images: { size, reclaimable }, "Local Volumes": …, "Build Cache": … }
function parseDf(stdout) {
  const df = {};
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      df[r.Type] = { size: r.Size, reclaimable: r.Reclaimable, count: r.TotalCount };
    } catch {
      // skip
    }
  }
  return df;
}

// "9.884GB" → "9.9GB", "61.58GB" → "62GB": the footer is narrow.
function shortSize(size) {
  const m = /^([\d.]+)\s*([A-Za-z]+)$/.exec(size ?? "");
  if (!m) return size ?? "";
  const n = Number(m[1]);
  return `${n >= 10 ? Math.round(n) : Math.round(n * 10) / 10}${m[2]}`;
}


// Docker's RFC 3339 times carry nanoseconds; not every Date parser takes more
// than milliseconds.
function parseTime(text) {
  return Date.parse(String(text ?? "").replace(/(\.\d{3})\d+/, "$1"));
}

function composeKey(project, info) {
  return `${project}\n${info.files.join(",")}`;
}


export default class Containers extends View {
  init(_props, cx) {
    // Given `dashboard` (in props(): Herdr passes init nothing), this copy is
    // a container's dashboard header.
    if (props()?.dashboard) {
      this.dash = new Dashboard();
      this.dash.init(undefined, cx);
      return;
    }
    this.containers = [];
    this.stats = {};
    this.context = null;
    this.host = null;
    this.error = null;
    this.loaded = false;
    this.loading = false;
    this.again = false;
    this.failures = 0; // polls failed in a row
    this.stale = null; // why the last poll failed, while the list still shows
    this.listed = false; // a poll has succeeded: there is a list to keep
    this.rowMore = null; // the row whose ⋯ line is open
    this.help = false;
    this.scroll = ScrollHandle.new();
    this.statsLoading = false;
    this.statsLoaded = false;
    // "all" | "running" | "problems"; older versions stored a showStopped flag.
    this.mode = loadJSON("containers.mode", null) ?? (loadJSON("containers.showStopped", true) ? "all" : "running");
    this.df = null;
    this.dfLoading = false;
    this.busyGlobal = {};
    this.composeLocal = {};
    this.composeBuild = {}; // composeKey → Map of service → built from a Dockerfile
    this.moreOpen = null;
    this.copied = null;
    this.selected = null;
    this.filterFocused = false;
    this.oom = {};
    this.focus = cx.focus_handle();
    // When render() last ran; 0 so a panel that starts hidden never polls.
    this.renderedAt = 0;
    this.hidden = false;
    this.probed = false;
    this.clockSkew = 0; // the daemon's clock minus ours, in seconds (see refreshContext)
    this.collapsed = loadJSON("containers.collapsed", {});
    this.busy = {};
    this.busyProject = {};
    this.expectedExit = {};
    this.pendingExits = [];
    this.firstPending = 0;
    this.exitTimer = null;
    // docker events are read in windows: [eventsUntil - overlap, now - 2s),
    // never reaching back before eventsFloor.
    this.eventsFloor = Date.now() / 1000;
    this.eventsUntil = this.eventsFloor;
    this.diffNext = false;
    this.stopped = {};
    this.eventsLoading = false;
    this.seenEvents = new Map();
    this.dies = {};
    this.muted = {};
    this.loopAt = {}; // when the die that tripped a crash-loop alert happened
    this.unhealthy = {};
    this.confirm = null;
    this.hovered = null;
    this.hoveredGroup = null;
    this.query = "";
    this.filter = InputState.new({ placeholder: "Filter by name, image or project  ( / )" });
    this.filter.on("change", (_e, cx) => { this.query = this.filter.value().trim().toLowerCase(); cx.notify(); });
    this.filter.on("focus", (_e, cx) => { this.filterFocused = true; cx.notify(); });
    this.filter.on("blur", (_e, cx) => { this.filterFocused = false; cx.notify(); });
    this.filter.on("submit", (_e, cx) => {
      this.focus.focus();
      this.selected = null;
      this.moveSelection(1, cx);
    });
    if (checking()) return;
    // "focusable" in mod.json: pane.go moves here and sends "focus".
    cx.spawn(async (cx) => {
      for (;;) {
        if ((await nextCommand()) !== "focus") continue;
        this.focus.focus();
        if (!this.selected) this.moveSelection(1, cx);
        cx.notify();
      }
    });
    cx.timer.every(POLL_MS, (cx) => {
      if (!this.active(cx)) return;
      const now = Date.now() / 1000;
      if (now - this.eventsUntil > EVENTS_GAP_S) {
        // Too long for the daemon's event history: diff the next poll instead.
        this.eventsFloor = now;
        this.eventsUntil = now;
        this.diffNext = true;
      }
      this.refresh(cx);
      this.refreshEvents(cx);
    });
    cx.timer.every(STATS_MS, (cx) => {
      if (!this.active(cx)) return;
      this.refreshStats(cx);
    });
    cx.timer.every(DF_MS, (cx) => {
      if (!this.active(cx)) return;
      this.refreshDf(cx);
    });
    this.refresh(cx);
    this.refreshContext(cx);
    this.refreshDf(cx);
  }

  // Whether timers should poll: not while the window is hidden, and not while
  // this panel is (see HIDDEN_MS). A hidden panel is off: when it's shown
  // again, what happened meanwhile is skipped, not reported.
  active(cx) {
    const now = Date.now();
    if (window()?.visible === false) {
      // Nothing renders while the window is away. A panel that was showing
      // stays "shown", so the window's own catch-up (diffExits) still runs.
      if (!this.hidden) this.renderedAt = now;
      return false;
    }
    if (now - this.renderedAt >= HIDDEN_MS) {
      // A shown panel renders only when a poll ends, and a slow docker can
      // take longer than HIDDEN_MS: ask for a render first, and call the
      // panel hidden only if the next tick finds that none came.
      if (this.probed) this.hidden = true;
      this.probed = true;
      cx.notify(); // if the panel is shown (again), this render notices
      return false;
    }
    this.probed = false;
    if (this.hidden) {
      this.hidden = false;
      this.eventsFloor = now / 1000;
      this.eventsUntil = now / 1000;
      this.diffNext = false;
      this.pendingExits = [];
    }
    return true;
  }

  // A poll skips if one is already in flight; `force` (after an action or the
  // refresh button) queues one more run instead, so results never overlap.
  refresh(cx, force = false) {
    if (this.loading) {
      if (force) this.again = true;
      return;
    }
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["ps", "-a", "--no-trunc", "--format", "{{json .}}"], { timeout: 10000 });
        if (r.code === 0) {
          const next = parse(r.stdout);
          // this.containers is still the list from before a gap or an outage.
          if (this.diffNext && this.loaded) this.diffExits(next, cx);
          this.diffNext = false;
          this.containers = next;
          this.error = null;
          this.stale = null;
          this.failures = 0;
          this.listed = true;
          this.checkComposeFiles(cx);
          if (!this.statsLoaded) this.refreshStats(cx);
        } else {
          this.failed(errText(r));
        }
      } catch (e) {
        this.failed(errText(null, e));
      }
      this.loaded = true;
      this.loading = false;
      if (this.again) {
        this.again = false;
        this.refresh(cx);
      }
      cx.notify();
    });
  }

  // A poll failed. The list stays (marked stale) until STALE_FAILS in a row.
  failed(text) {
    this.failures++;
    if (!this.listed || this.failures >= STALE_FAILS) {
      this.error = text;
      this.stale = null;
    } else {
      this.stale = text;
    }
  }

  refreshStats(cx) {
    if (this.statsLoading || !this.containers.some((c) => c.state === "running")) return;
    this.statsLoading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["stats", "--no-stream", "--format", "{{json .}}"], { timeout: 15000 });
        if (r.code === 0) {
          this.stats = parseStats(r.stdout);
          this.statsLoaded = true;
        }
      } catch {
        // stats are decoration; the main poll reports docker being unreachable
      }
      this.statsLoading = false;
      cx.notify();
    });
  }

  // `docker system df` can take seconds with a big build cache: once a minute.
  refreshDf(cx) {
    if (this.dfLoading) return;
    this.dfLoading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["system", "df", "--format", "{{json .}}"], { timeout: 30000 });
        if (r.code === 0) this.df = parseDf(r.stdout);
      } catch {
        // decoration, like stats
      }
      this.dfLoading = false;
      cx.notify();
    });
  }

  // The compose files are paths on the machine compose ran on. Offer up/pull/down
  // only when they're readable here (not, say, on a remote context's host).
  checkComposeFiles(cx) {
    // Containers of one project can record different files (`-f a.yml` for
    // one service, `-f a.yml -f b.yml` for another): check each set.
    for (const c of this.containers) {
      if (!c.compose || c.project === NO_PROJECT) continue;
      const project = c.project;
      const info = c.compose;
      const key = composeKey(project, info);
      if (key in this.composeLocal) continue;
      this.composeLocal[key] = false;
      cx.spawn(async (cx) => {
        const ok = await filesHere(info.files);
        this.composeLocal[key] = ok;
        cx.notify();
        if (ok) {
          this.composeBuild[key] = await composeBuilds(project, info);
          cx.notify();
        }
      });
    }
  }

  composeProjects() {
    const projects = new Map();
    for (const c of this.containers) {
      if (c.compose && c.project !== NO_PROJECT && !projects.has(c.project)) projects.set(c.project, c.compose);
    }
    return projects;
  }

  refreshContext(cx) {
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["context", "show"], { timeout: 5000 });
        this.context = r.code === 0 ? r.stdout.trim() || null : null;
      } catch {
        this.context = null;
      }
      try {
        const r = await exec("docker", ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"], { timeout: 5000 });
        this.host = r.code === 0 ? remoteHost(r.stdout.trim()) : null;
      } catch {
        this.host = null;
      }
      // docker events' --since/--until are read by the daemon's clock, which
      // on a remote context may not be ours.
      try {
        const before = Date.now();
        const r = await exec("docker", ["info", "--format", "{{.SystemTime}}"], { timeout: 10000 });
        const daemon = r.code === 0 ? parseTime(r.stdout.trim()) : NaN;
        const skew = (daemon - (before + Date.now()) / 2) / 1000;
        // Under a second is the time the call took, not a different clock.
        this.clockSkew = Number.isFinite(skew) && Math.abs(skew) >= 1 ? skew : 0;
      } catch {
        this.clockSkew = 0;
      }
      cx.notify();
    });
  }

  // Exits, crash loops and health changes come from `docker events` rather
  // than from diffing polls: that also sees `--rm` containers, which are gone
  // before the next poll, and containers that restart between two polls.
  // exec can't follow a stream, so each poll reads a past window; windows
  // overlap and seenEvents drops repeats.
  refreshEvents(cx) {
    if (this.eventsLoading) return;
    const now = Date.now() / 1000;
    // --until in the future makes docker wait for it: stay behind the clock.
    const until = now - 2;
    const since = Math.max(this.eventsUntil - EVENTS_OVERLAP_S, this.eventsFloor);
    if (until <= since) return;
    this.eventsLoading = true;
    const skew = this.clockSkew;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["events", "--since", (since + skew).toFixed(3), "--until", (until + skew).toFixed(3),
          "--filter", "type=container", "--format", "{{json .}}"], { timeout: 10000 });
        if (r.code === 0) {
          this.eventsUntil = until;
          this.handleEvents(r.stdout, cx);
        }
      } catch {
        // the main poll reports docker being unreachable
      }
      this.eventsLoading = false;
      const keep = Date.now() - 2 * EVENTS_OVERLAP_S * 1000;
      for (const [key, t] of this.seenEvents) if (t < keep) this.seenEvents.delete(key);
      for (const id of Object.keys(this.stopped)) {
        if (Date.now() - this.stopped[id] > 4 * STOP_GRACE_MS) delete this.stopped[id];
      }
      for (const id of Object.keys(this.expectedExit)) {
        if (Date.now() - this.expectedExit[id] >= EXPECTED_EXIT_MS) delete this.expectedExit[id];
      }
    });
  }

  handleEvents(stdout, cx) {
    const events = [];
    for (const line of stdout.split("\n")) {
      if (!line.trim()) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        continue;
      }
      const id = ev.Actor?.ID;
      const action = ev.Action ?? ev.status ?? "";
      const key = `${ev.timeNano}:${id}:${action}`;
      if (!id || this.seenEvents.has(key)) continue;
      this.seenEvents.set(key, Date.now());
      // Event times are the daemon's: bring them to our clock.
      const at = ev.timeNano ? ev.timeNano / 1e6 - this.clockSkew * 1000 : Date.now();
      events.push({ id, action, at, a: ev.Actor.Attributes ?? {} });
    }
    // Docker sends a stop's `die` before its `stop`: note the stops first, so
    // a requested exit never counts towards a crash loop.
    for (const e of events) if (e.action === "stop") this.onStop(e.id, e.at);
    for (const { id, action, at, a } of events) {
      const c = {
        id,
        name: a.name ?? id.slice(0, 12),
        image: a.image ?? "",
        project: a["com.docker.compose.project"] ?? NO_PROJECT,
        service: a["com.docker.compose.service"],
      };
      if (action === "oom") this.oom[id] = true;
      else if (action === "start") {
        delete this.oom[id];
        // A restart begins a new run: if it turns unhealthy, say so again.
        delete this.unhealthy[id];
      } else if (action === "die") this.onDie({ ...c, code: a.exitCode ?? null, oom: Boolean(this.oom[id]) }, at, cx);
      else if (action.startsWith("health_status")) this.onHealth(c, action.split(":").pop().trim());
    }
  }

  // Exits during a gap in the event history: running before, stopped now.
  // Without events a requested stop can't be told apart, except by its 143.
  diffExits(next, cx) {
    const before = new Map(this.containers.map((c) => [c.id, c.state]));
    for (const c of next) {
      if (before.get(c.id) !== "running" || (c.state !== "exited" && c.state !== "dead")) continue;
      if (c.code === "143") continue;
      this.onDie({ ...c, oom: false }, Date.now(), cx);
    }
  }

  // A stop event usually comes just before its die, but not always after.
  onStop(id, at) {
    this.stopped[id] = at;
    this.pendingExits = this.pendingExits.filter((p) => p.id !== id);
    if (this.dies[id]) this.dies[id] = this.dies[id].filter((t) => Math.abs(t - at) >= STOP_GRACE_MS);
    // Its die came in an earlier window and was taken for a crash loop:
    // the alert is out, but don't keep the container muted for it.
    if (Math.abs((this.loopAt[id] ?? -Infinity) - at) < STOP_GRACE_MS) delete this.muted[id];
  }

  onDie(c, at, cx) {
    const now = Date.now();
    if (now - (this.expectedExit[c.id] ?? 0) < EXPECTED_EXIT_MS) return;
    if (Math.abs(at - (this.stopped[c.id] ?? -Infinity)) < STOP_GRACE_MS) return;
    if ((this.muted[c.id] ?? 0) > now) return;
    if (this.pendingExits.some((p) => p.id === c.id && Math.abs(p.at - at) < 1000)) return;
    const dies = (this.dies[c.id] ?? []).filter((t) => at - t < LOOP_WINDOW_MS);
    dies.push(at);
    this.dies[c.id] = dies;
    if (dies.length >= LOOP_COUNT) {
      this.pendingExits = this.pendingExits.filter((p) => p.id !== c.id);
      delete this.dies[c.id];
      this.muted[c.id] = now + LOOP_MUTE_MS;
      this.loopAt[c.id] = at;
      notify({
        title: `${c.service ?? c.name} keeps crashing`,
        body: `Exited ${dies.length} times in ${span(at - dies[0])}${c.code ? `, last with ${describeCode(c.code, c.oom)}` : ""}. Muted for 15 minutes.`,
        level: "error",
        action: { name: "tab.new", args: this.logsTab(c) },
      });
      return;
    }
    this.pendingExits.push({ ...c, at });
    if (!this.firstPending) this.firstPending = now;
    this.exitTimer?.cancel();
    const wait = Math.max(0, Math.min(EXIT_BATCH_MS, this.firstPending + EXIT_MAX_WAIT_MS - now));
    this.exitTimer = cx.timer.after(wait, () => this.flushExits());
  }

  // Docker repeats health_status on every check; alert once per turn to unhealthy.
  onHealth(c, status) {
    if (status === "unhealthy") {
      if (this.unhealthy[c.id] || (this.muted[c.id] ?? 0) > Date.now()) return;
      this.unhealthy[c.id] = true;
      notify({
        title: `${c.service ?? c.name} is unhealthy`,
        body: c.project === NO_PROJECT ? c.image : `${c.project} · ${c.image}`,
        level: "warning",
        action: { name: "tab.new", args: this.logsTab(c) },
      });
    } else if (status === "healthy") {
      delete this.unhealthy[c.id];
    }
  }

  flushExits() {
    const exits = this.pendingExits;
    this.pendingExits = [];
    this.firstPending = 0;
    this.exitTimer = null;
    if (exits.length === 0) return;
    // A `--rm` container is gone by now, and so are its logs.
    const exists = new Set(this.containers.map((c) => c.id));
    // 0 is a clean exit and 143 is SIGTERM, what `docker stop` sends.
    const failed = exits.filter((c) => c.code !== "0" && c.code !== "143").length;
    const level = failed ? "warning" : "info";
    if (exits.length === 1) {
      const c = exits[0];
      notify({
        title: `${c.service ?? c.name} exited${c.code ? ` (${describeCode(c.code, c.oom)})` : ""}`,
        body: c.project === NO_PROJECT ? c.image : `${c.project} · ${c.image}`,
        level,
        action: exists.has(c.id) ? { name: "tab.new", args: this.logsTab(c) } : undefined,
      });
      return;
    }
    // "shop: api, db, web +9 more" per project.
    const byProject = new Map();
    for (const c of exits) {
      const name = c.project === NO_PROJECT ? "standalone" : c.project;
      if (!byProject.has(name)) byProject.set(name, []);
      byProject.get(name).push(c.service ?? c.name);
    }
    const body = [...byProject].map(([project, names]) => {
      const shown = names.slice(0, 4).join(", ");
      return `${project}: ${shown}${names.length > 4 ? ` +${names.length - 4} more` : ""}`;
    }).join("\n");
    const projects = new Set(exits.map((c) => c.project));
    const only = projects.size === 1 ? [...projects][0] : null;
    notify({
      title: `${exits.length} containers exited${failed ? ` (${failed} with errors)` : ""}`,
      body,
      level,
      action: only && only !== NO_PROJECT
        ? { name: "tab.new", args: { name: `logs: ${only}`, argv: ["docker", "compose", "-p", only, "logs", "-f", "--tail", "100"] } }
        : undefined,
    });
  }

  expectExit(containers) {
    const now = Date.now();
    for (const c of containers) this.expectedExit[c.id] = now;
  }

  // Runs a docker command, marking `busyMap[key]` for the spinner meanwhile.
  // `done(r)` runs after a success.
  runDocker(busyMap, key, verb, args, what, cx, done = null) {
    if (busyMap[key]) return;
    busyMap[key] = verb;
    cx.notify();
    cx.spawn(async (cx) => {
      let r = null;
      let err = null;
      try {
        r = await exec("docker", args, { timeout: 900000 });
      } catch (e) {
        err = e;
      }
      if (err || r.code !== 0) {
        notify({ title: `${verb} ${what} failed`, body: errText(r, err), level: "error" });
      } else {
        done?.(r, cx);
      }
      delete busyMap[key];
      this.refresh(cx, true);
      this.refreshStats(cx);
    });
  }

  act(c, verb, cx) {
    if (verb === "stop" || verb === "restart") this.expectExit([c]);
    this.runDocker(this.busy, c.id, verb, [verb, c.id], c.name, cx);
  }

  // docker compose v2 finds a project's containers by label, so no compose file is needed.
  actProject(project, verb, cx) {
    if (verb === "stop" || verb === "restart") this.expectExit(this.containers.filter((c) => c.project === project));
    const args = verb === "rm" ? ["compose", "-p", project, "rm", "-f"] : ["compose", "-p", project, verb];
    this.runDocker(this.busyProject, project, verb, args, project, cx);
  }

  // up/pull/down need the compose files, and their output is worth watching,
  // so they run in a tab that stays open until Enter.
  composeTab(project, info, verb) {
    const args = verb === "up" ? ["up", "-d"] : [verb];
    if (verb !== "pull") this.expectExit(this.containers.filter((c) => c.project === project));
    const argv = [...composeBase(project, info), ...args];
    run("tab.new", { name: `compose ${verb}: ${project}`, folder: info.dir, argv: ["sh", "-c", TAB_SCRIPT, "sh", ...argv] });
  }

  // Whether this container's service can be rebuilt here: true (a build),
  // false (an image: pull & recreate), or null (no compose files here).
  rebuildable(c) {
    if (!c.compose || !c.service || c.project === NO_PROJECT) return null;
    const key = composeKey(c.project, c.compose);
    const builds = this.composeLocal[key] ? this.composeBuild[key] : null;
    return builds?.get(c.service) ?? null;
  }

  rebuild(c) {
    const build = this.rebuildable(c);
    if (build === null) return;
    this.expectExit([c]);
    run("tab.new", rebuildTab(c.project, c.compose, c.service, build));
  }

  prune(cx) {
    this.runDocker(this.busyGlobal, "prune", "prune", ["system", "prune", "-f"], "unused data", cx, (r, cx) => {
      const freed = /Total reclaimed space:\s*(.+)/.exec(r.stdout)?.[1]?.trim();
      notify({ title: "Pruned", body: freed ? `Reclaimed ${freed}` : undefined, level: "success" });
      this.refreshDf(cx);
    });
  }

  // A destructive button asks once: the first click arms it, a second within
  // CONFIRM_MS runs it.
  confirmed(key, cx) {
    if (this.confirm === key) {
      this.confirm = null;
      return true;
    }
    this.confirm = key;
    cx.timer.after(CONFIRM_MS, (cx) => {
      if (this.confirm === key) {
        this.confirm = null;
        cx.notify();
      }
    });
    cx.notify();
    return false;
  }

  copy(c, full, cx) {
    cx.write_to_clipboard(full ? c.id : c.name);
    this.copied = c.id;
    cx.timer.after(1500, (cx) => {
      if (this.copied === c.id) {
        this.copied = null;
        cx.notify();
      }
    });
    cx.notify();
  }

  logsTab(c) {
    return { name: `logs: ${c.name}`, argv: ["docker", "logs", "-f", "--tail", "300", c.id] };
  }

  openDashboard(c, cx) {
    cx.spawn(async () => { await openDashboardWindow(c.name); });
  }

  openLogs(c) {
    run("tab.new", this.logsTab(c));
  }

  openProjectLogs(project) {
    run("tab.new", { name: `logs: ${project}`, argv: ["docker", "compose", "-p", project, "logs", "-f", "--tail", "100"] });
  }

  openShell(c) {
    // bash when the image has it, otherwise sh.
    const script = "command -v bash >/dev/null 2>&1 && exec bash || exec sh";
    run("tab.new", { name: `shell: ${c.name}`, argv: ["docker", "exec", "-it", c.id, "sh", "-c", script] });
  }

  openInspect(c) {
    run("tab.new", { name: `inspect: ${c.name}`, argv: ["sh", "-c", 'docker inspect "$1" | ${PAGER:-less}', "sh", c.id] });
  }

  setMode(mode, cx) {
    this.mode = mode;
    localStorage.setItem("containers.mode", JSON.stringify(mode));
    cx.notify();
  }

  toggleGroup(name, cx) {
    if (this.collapsed[name]) delete this.collapsed[name];
    else this.collapsed[name] = true;
    localStorage.setItem("containers.collapsed", JSON.stringify(this.collapsed));
    cx.notify();
  }

  matches(c) {
    if (this.mode === "running" && c.state !== "running") return false;
    if (this.mode === "problems" && !isProblem(c, this.oom[c.id])) return false;
    if (!this.query) return true;
    const project = c.project === NO_PROJECT ? "" : c.project;
    return [c.name, c.service, c.image, project].some((s) => s && s.toLowerCase().includes(this.query));
  }

  groups() {
    const byProject = new Map();
    for (const c of this.containers.filter((c) => this.matches(c))) {
      if (!byProject.has(c.project)) byProject.set(c.project, []);
      byProject.get(c.project).push(c);
    }
    const names = [...byProject.keys()].sort((a, b) =>
      a === NO_PROJECT ? 1 : b === NO_PROJECT ? -1 : a.localeCompare(b));
    return names.map((name) => ({
      name,
      items: byProject.get(name).sort((a, b) => (a.service ?? a.name).localeCompare(b.service ?? b.name)),
    }));
  }

  // What the list shows, top to bottom, one entry per child of the scroll
  // area: group headers, an open ⋯ row, and the rows of open groups. Entries
  // with a `key` are what the arrow keys walk.
  entries() {
    const out = [];
    for (const g of this.groups()) {
      // While filtering, show every match even in a collapsed group.
      const closed = Boolean(this.collapsed[g.name]) && !this.query;
      const compose = g.name !== NO_PROJECT;
      const info = compose ? (g.items.find((c) => c.compose)?.compose ?? this.composeProjects().get(g.name)) : null;
      out.push({ group: g, key: groupKey(g.name), closed, info, first: out.length === 0 });
      if (info && this.moreOpen === g.name) out.push({ compose: g, info });
      if (!closed) for (const c of g.items) out.push({ row: c, key: c.id });
    }
    return out;
  }

  // Moves the selection over rows and group headers, and scrolls it into
  // view. From nothing it starts on a row: the first, or the last going up.
  moveSelection(delta, cx) {
    const all = this.entries();
    const items = all.filter((e) => e.key);
    const i = items.findIndex((e) => e.key === this.selected);
    let next;
    if (i < 0) {
      const rows = items.filter((e) => e.row);
      next = delta > 0 ? rows[0] : rows.at(-1);
      next ??= delta > 0 ? items[0] : items.at(-1);
    } else {
      next = items[Math.max(0, Math.min(items.length - 1, i + delta))];
    }
    if (!next) return;
    this.select(next.key, all);
    cx.notify();
  }

  select(key, all = this.entries()) {
    this.selected = key;
    const at = all.findIndex((e) => e.key === key);
    if (at >= 0) this.scroll.scroll_to_item(at);
  }

  // Keys while the panel has focus. Stop and restart ask for a second press
  // (as rm asks for a second click); removing stays on the mouse.
  onKey(e, cx) {
    const m = e.modifiers;
    if (m.control || m.alt || m.platform) return;
    if (this.filterFocused) {
      if (e.key === "escape") {
        if (this.filter.value()) {
          this.filter.set_value("");
          this.query = "";
        } else {
          this.focus.focus();
        }
      } else if (e.key === "down") {
        this.focus.focus();
        this.selected = null;
        this.moveSelection(1, cx);
      } else {
        return;
      }
      cx.stop_propagation();
      cx.notify();
      return;
    }
    const c = this.containers.find((x) => x.id === this.selected);
    const g = c ? null : this.groups().find((x) => groupKey(x.name) === this.selected);
    const key = e.key_char === "/" || e.key_char === "?" ? e.key_char : e.key;
    switch (key) {
      case "/": this.filter.focus(); break;
      case "?": this.help = !this.help; break;
      case "down": case "j": this.moveSelection(1, cx); break;
      case "up": case "k": this.moveSelection(-1, cx); break;
      case "enter":
        if (c) this.openDashboard(c, cx);
        else if (g) this.toggleGroup(g.name, cx);
        break;
      case "left": {
        // Folds the group (of the selected row) and moves to its header.
        const name = g?.name ?? c?.project;
        if (name == null || this.query) break;
        if (!this.collapsed[name]) this.toggleGroup(name, cx);
        this.select(groupKey(name));
        break;
      }
      case "right": if (g && this.collapsed[g.name]) this.toggleGroup(g.name, cx); break;
      case "l":
        if (c) this.openLogs(c);
        else if (g && g.name !== NO_PROJECT) this.openProjectLogs(g.name);
        break;
      case "s": if (c?.state === "running") this.openShell(c); break;
      case "i": if (c) this.openInspect(c); break;
      case "y": if (c) this.copy(c, m.shift, cx); break;
      case "x":
        if (!c || this.busy[c.id]) break;
        if (c.state === "paused") this.act(c, "unpause", cx);
        else if (c.state !== "running" && c.state !== "restarting") this.act(c, "start", cx);
        else if (this.confirmed(`kstop-${c.id}`, cx)) this.act(c, "stop", cx);
        break;
      case "r": if (c && !this.busy[c.id] && this.confirmed(`krestart-${c.id}`, cx)) this.act(c, "restart", cx); break;
      case "escape":
        if (this.help) {
          this.help = false;
          break;
        }
        this.selected = null;
        if (this.query) {
          this.filter.set_value("");
          this.query = "";
        }
        break;
      default: return;
    }
    cx.stop_propagation();
    cx.notify();
  }

  button(t, id, label, tip, onClick, color) {
    return div().id(id).flex_none().px(5).py(1).rounded(4).text_size(11).text_color(color ?? t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(color ?? t.foreground))
      .tooltip(tip)
      .on_click((e, cx) => { cx.stop_propagation(); onClick(cx, e); })
      .child(label);
  }

  spinner(t, verb) {
    return h_flex().flex_none().gap(4).text_size(11).font_normal().text_color(t.working)
      .child(div().frames(SPINNER, 90))
      .child(`${verb}…`);
  }

  // The buttons a hovered row shows: the few used most. The rest are behind ⋯
  // (rowMore), so the name keeps its room in a narrow panel.
  rowActions(t, c) {
    const running = c.state === "running";
    const paused = c.state === "paused";
    const rmKey = `rm-${c.id}`;
    const armed = this.confirm === rmKey;
    const open = this.rowMore === c.id;
    return h_flex().flex_none().gap(2).items_center()
      .when(running, (el) => el.child(this.button(t, `stop-${c.id}`, "■", "Stop (x)", (cx) => this.act(c, "stop", cx))))
      .when(paused, (el) => el.child(this.button(t, `unpause-${c.id}`, "▶", "Unpause (x)", (cx) => this.act(c, "unpause", cx))))
      .when(!running && !paused, (el) => el.child(this.button(t, `start-${c.id}`, "▶", "Start (x)", (cx) => this.act(c, "start", cx))))
      .child(this.button(t, `restart-${c.id}`, "↻", "Restart (r)", (cx) => this.act(c, "restart", cx)))
      .when(!running && !paused, (el) => el.child(this.button(t, rmKey, armed ? "rm?" : "rm",
        armed ? "Click again to remove" : "Remove this container",
        (cx) => { if (this.confirmed(rmKey, cx)) this.act(c, "rm", cx); }, armed ? t.blocked : null)))
      .child(this.button(t, `logs-${c.id}`, "logs", "Follow logs in a new tab (l)", () => this.openLogs(c)))
      .child(this.button(t, `more-${c.id}`, "⋯", open ? "Hide more actions" : "More: pause, rebuild, shell, inspect, copy",
        (cx) => { this.rowMore = open ? null : c.id; cx.notify(); }, open ? t.foreground : null));
  }

  // The ⋯ line under a row.
  rowMoreActions(t, c) {
    const running = c.state === "running";
    const build = this.rebuildable(c);
    const buildKey = `rebuild-${c.id}`;
    const armed = this.confirm === buildKey;
    const copied = this.copied === c.id;
    const what = build ? "rebuild" : "pull & recreate";
    return h_flex().pl(14).gap(2).items_center()
      .when(running, (el) => el.child(this.button(t, `pause-${c.id}`, "pause", "Pause: freeze its processes", (cx) => this.act(c, "pause", cx))))
      .when(build !== null, (el) => el.child(this.button(t, buildKey, armed ? `${what}?` : what,
        armed ? "Click again: its container is replaced" : rebuildTip(build, c.service),
        (cx) => { if (this.confirmed(buildKey, cx)) this.rebuild(c); }, armed ? t.blocked : null)))
      .when(running, (el) => el.child(this.button(t, `sh-${c.id}`, "shell", "Open a shell in a new tab (s)", () => this.openShell(c))))
      .child(this.button(t, `inspect-${c.id}`, "inspect", "Inspect in a new tab (i)", () => this.openInspect(c)))
      .child(this.button(t, `copy-${c.id}`, copied ? "copied ✓" : "copy", "Copy name; shift-click copies the full ID (y, Y)",
        (cx, e) => this.copy(c, e.modifiers.shift, cx), copied ? t.done : null));
  }

  statusLine(c) {
    const hint = c.state === "exited" ? exitHint(c.code, this.oom[c.id]) : null;
    const status = shortStatus(c.status);
    return hint ? `${status} · ${hint}` : status;
  }

  row(t, c, focused) {
    const running = c.state === "running";
    const busy = this.busy[c.id];
    const selected = focused && this.selected === c.id;
    const hovered = this.hovered === c.id || selected;
    const label = c.service ?? c.name;
    const stats = running ? this.stats[c.name] : null;
    const problem = isProblem(c, this.oom[c.id]);
    // A stop or restart key waiting for its second press.
    const asked = this.confirm === `kstop-${c.id}` ? "x again to stop"
      : this.confirm === `krestart-${c.id}` ? "r again to restart" : null;

    return v_flex().id(`row-${c.id}`).mt(1).px(10).py(5).gap(1).rounded(6)
      .when(selected, (el) => el.bg(t.hover))
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => {
        this.hovered = h ? c.id : (this.hovered === c.id ? null : this.hovered);
        if (!h && (this.confirm === `rm-${c.id}` || this.confirm === `rebuild-${c.id}`)) this.confirm = null;
        if (!h && this.rowMore === c.id) this.rowMore = null;
        cx.notify();
      })
      .on_click((_e, cx) => {
        this.selected = c.id;
        this.openDashboard(c, cx);
        cx.notify();
      })
      .child(h_flex().gap(8).items_center()
        .child(busy
          ? div().flex_none().w(8).text_size(10).text_color(t.working).frames(SPINNER, 90)
          : div().id(`dot-${c.id}`).flex_none().size(8).rounded(4).bg(t[dotColor(c)])
            .tooltip(c.health ? `${c.state}, ${c.health}` : c.state))
        .child(div().id(`name-${c.id}`).flex_1().min_w(0).truncate().text_size(12.5)
          .text_color(running ? t.foreground : t.muted)
          .tooltip(`${c.name}\n${c.image}\n${c.id.slice(0, 12)}`).child(label))
        .when(Boolean(asked), (el) => el.child(div().flex_none().text_size(11).text_color(t.blocked).child(asked)))
        .when(!asked && hovered && !busy, (el) => el.child(this.rowActions(t, c)))
        .when(!asked && !hovered && !busy && Boolean(stats), (el) => el.child(div().flex_none().text_size(11).text_color(t.muted).child(stats)))
        .when(Boolean(busy), (el) => el.child(div().flex_none().text_size(11).text_color(t.working).child(`${busy}…`))))
      .child(h_flex().pl(16).gap(8).text_size(11).text_color(t.muted)
        .child(div().id(`status-${c.id}`).flex_1().min_w(0).truncate().tooltip(`${c.status}\n${c.image}`)
          .when(problem, (el) => el.text_color(t.blocked)).child(this.statusLine(c)))
        .when(c.ports.length > 0, (el) => el.child(h_flex().flex_none().gap(6).text_color(t.accent)
          .children(c.ports.map((p) => this.portLink(t, c, p))))))
      .when(this.rowMore === c.id && hovered && !busy, (el) => el.child(this.rowMoreActions(t, c)));
  }

  // Where a published port is reachable from here; null when it isn't.
  portUrl(p) {
    return portUrl(p, this.host);
  }

  portLink(t, c, p) {
    const el = div().id(`port-${c.id}-${p.label}`).child(p.label);
    const url = p.tcp ? this.portUrl(p) : null;
    if (!url) return el;
    return el.cursor_pointer().hover((s) => s.text_color(t.foreground).underline())
      .tooltip(`Open ${url}`)
      .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); });
  }

  groupActions(t, g, up, info) {
    const stopped = g.items.filter((c) => c.state === "exited" || c.state === "created" || c.state === "dead").length;
    const rmKey = `grm-${g.name}`;
    const stopKey = `gstop-${g.name}`;
    const restartKey = `grestart-${g.name}`;
    const armed = this.confirm === rmKey;
    const open = this.moreOpen === g.name;
    return h_flex().flex_none().gap(2).items_center().font_normal()
      .when(up > 0, (el) => el.child(this.button(t, stopKey, this.confirm === stopKey ? "stop?" : "■",
        this.confirm === stopKey ? `Click again to stop ${up} container${up === 1 ? "" : "s"}` : "Stop project",
        (cx) => { if (this.confirmed(stopKey, cx)) this.actProject(g.name, "stop", cx); }, this.confirm === stopKey ? t.blocked : null)))
      .when(up < g.items.length, (el) => el.child(this.button(t, `gstart-${g.name}`, "▶", "Start project", (cx) => this.actProject(g.name, "start", cx))))
      .child(this.button(t, restartKey, this.confirm === restartKey ? "restart?" : "↻",
        this.confirm === restartKey ? "Click again to restart every container of the project" : "Restart project",
        (cx) => { if (this.confirmed(restartKey, cx)) this.actProject(g.name, "restart", cx); }, this.confirm === restartKey ? t.blocked : null))
      .when(stopped > 0, (el) => el.child(this.button(t, rmKey, armed ? "rm?" : "rm",
        armed ? `Click again to remove ${stopped} stopped` : "Remove the project's stopped containers",
        (cx) => { if (this.confirmed(rmKey, cx)) this.actProject(g.name, "rm", cx); }, armed ? t.blocked : null)))
      .child(this.button(t, `glogs-${g.name}`, "logs", "Follow project logs in a new tab", () => this.openProjectLogs(g.name)))
      .when(Boolean(info), (el) => el.child(this.button(t, `gmore-${g.name}`, "⋯",
        open ? "Hide compose actions" : "Compose actions: up, pull, down, folder",
        (cx) => { this.moreOpen = open ? null : g.name; cx.notify(); }, open ? t.foreground : null)));
  }

  // The ⋯ row under a project header: actions that need its compose files.
  composeRow(t, g, info) {
    const local = this.composeLocal[composeKey(g.name, info)];
    const downKey = `gdown-${g.name}`;
    const armed = this.confirm === downKey;
    const done = (cx) => { this.moreOpen = null; cx.notify(); };
    const files = info.files.join("\n");
    if (!local) {
      return div().px(26).pb(4).text_size(11).text_color(t.dim).tooltip(files || info.dir)
        .child("Compose files aren't on this machine");
    }
    return h_flex().px(22).pb(4).gap(2).items_center()
      .child(this.button(t, `gup-${g.name}`, "up", `docker compose up -d: create or update to match\n${files}`,
        (cx) => { this.composeTab(g.name, info, "up"); done(cx); }))
      .child(this.button(t, `gpull-${g.name}`, "pull", "docker compose pull: fetch newer images (then use up)",
        (cx) => { this.composeTab(g.name, info, "pull"); done(cx); }))
      .child(this.button(t, downKey, armed ? "down?" : "down",
        armed ? "Click again: stop and remove the project's containers and networks" : "docker compose down",
        (cx) => { if (this.confirmed(downKey, cx)) { this.composeTab(g.name, info, "down"); done(cx); } }, armed ? t.blocked : null))
      .child(this.button(t, `gdir-${g.name}`, "folder", `Open a terminal in ${info.dir}`,
        (cx) => { run("tab.new", { name: g.name, folder: info.dir }); done(cx); }));
  }

  // A project's header line.
  groupHeader(t, e, focused) {
    const g = e.group;
    const up = g.items.filter((c) => c.state === "running").length;
    const compose = g.name !== NO_PROJECT;
    const title = compose ? g.name : "standalone";
    const busy = this.busyProject[g.name];
    const showActions = compose && !busy && (this.hoveredGroup === g.name || this.moreOpen === g.name);
    return h_flex().id(`g-${g.name}`).mt(e.first ? 0 : 8).px(8).py(4).gap(6).items_center().rounded(4).cursor_pointer()
      .text_size(11).font_semibold().text_color(t.muted).hover((s) => s.text_color(t.foreground))
      .when(focused && this.selected === e.key, (el) => el.bg(t.hover).text_color(t.foreground))
      .on_hover((h, cx) => {
        this.hoveredGroup = h ? g.name : (this.hoveredGroup === g.name ? null : this.hoveredGroup);
        if (!h && [`grm-${g.name}`, `gstop-${g.name}`, `grestart-${g.name}`].includes(this.confirm)) this.confirm = null;
        cx.notify();
      })
      .on_click((_e, cx) => this.toggleGroup(g.name, cx))
      .child(div().flex_none().w(10).child(e.closed ? "▸" : "▾"))
      .child(div().flex_1().min_w(0).truncate().child(title))
      .when(showActions, (el) => el.child(this.groupActions(t, g, up, e.info)))
      .when(Boolean(busy), (el) => el.child(this.spinner(t, busy)))
      .when(!showActions && !busy, (el) => el.child(div().id(`gcount-${g.name}`).flex_none().text_color(t.dim).font_normal()
        .tooltip(`${up} of ${g.items.length} running`).child(`${up}/${g.items.length}`)));
  }

  // An empty list says why, with the way out.
  empty(t, why, id, label, onClick) {
    return h_flex().p(12).gap(8).items_center().text_size(12).text_color(t.dim)
      .child(div().child(why))
      .when(Boolean(id), (el) => el.child(this.button(t, id, label, label, onClick, t.accent)));
  }

  // The list's children: one element per entry of entries(), so an entry's
  // index is its child's (select() scrolls by it).
  body(t, focused) {
    if (this.error) {
      const denied = /permission denied/i.test(this.error);
      return [v_flex().p(12).gap(6).text_size(12)
        .child(div().text_color(t.blocked).child(denied ? "No permission to talk to Docker" : "Docker isn't reachable"))
        .child(div().text_color(t.muted).child(denied
          ? "Log out and back in so your docker group membership applies, then reopen this panel."
          : this.error))];
    }
    if (!this.loaded) return [div().p(12).text_size(12).text_color(t.dim).child("Loading…")];
    const entries = this.entries();
    if (entries.length === 0) {
      const all = (cx) => this.setMode("all", cx);
      if (this.query) {
        return [this.empty(t, "No matching containers", "empty-clear", "clear filter", (cx) => {
          this.filter.set_value("");
          this.query = "";
          cx.notify();
        })];
      }
      if (this.mode === "problems") return [this.empty(t, "Nothing needs attention", "empty-all", "show all", all)];
      if (this.containers.length) return [this.empty(t, "No running containers", "empty-all", "show all", all)];
      return [this.empty(t, "No containers")];
    }
    return entries.map((e) => (e.group ? this.groupHeader(t, e, focused)
      : e.compose ? this.composeRow(t, e.compose, e.info)
      : this.row(t, e.row, focused)));
  }

  // What the keys do, shown by "?".
  helpBlock(t) {
    const keys = [
      ["↑ ↓  j k", "move"], ["enter", "dashboard, or fold a group"], ["← →", "fold, unfold the group"],
      ["l", "logs"], ["s", "shell"], ["i", "inspect"], ["y  Y", "copy name, full ID"],
      ["x", "stop (press twice) or start"], ["r", "restart (press twice)"],
      ["/", "filter"], ["esc", "clear"], ["?", "hide this"],
    ];
    return v_flex().id("help").flex_none().px(12).py(6).gap(1).border_t(1).border_color(t.border).text_size(11)
      .children(keys.map(([k, what]) => h_flex().gap(8)
        .child(div().flex_none().w(64).text_color(t.foreground).child(k))
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(what))));
  }

  // Disk use and prune, under the list.
  footer(t) {
    const df = this.error ? null : this.df;
    const parts = df ? [["Images", "Images"], ["Volumes", "Local Volumes"], ["Cache", "Build Cache"]]
      .filter(([, key]) => df[key])
      .map(([label, key]) => `${label} ${shortSize(df[key].size)}`) : [];
    const tip = df ? Object.entries(df).map(([type, d]) => `${type}: ${d.size}, ${d.reclaimable} reclaimable`).join("\n") : "";
    const busy = this.busyGlobal.prune;
    const armed = this.confirm === "prune";
    return h_flex().flex_none().h(26).px(12).gap(4).items_center().border_t(1).border_color(t.border).text_size(11)
      .child(div().id("df").flex_1().min_w(0).truncate().text_color(t.dim).tooltip(tip).child(parts.join(" · ")))
      .child(this.button(t, "help-toggle", "?", this.help ? "Hide the keys" : "Keys: what the keyboard does here (?)",
        (cx) => { this.help = !this.help; cx.notify(); }, this.help ? t.foreground : null))
      .when(Boolean(df), (el) => el.child(busy ? this.spinner(t, busy) : this.button(t, "prune", armed ? "prune?" : "prune",
        armed ? "Click again to prune"
          : "docker system prune: remove stopped containers, unused networks, dangling images and build cache. Volumes are kept.",
        (cx) => { if (this.confirmed("prune", cx)) this.prune(cx); }, armed ? t.blocked : null)));
  }

  async close(cx) {
    await this.dash?.close(cx);
  }

  render(cx) {
    if (this.dash) return this.dash.render(cx);
    this.renderedAt = Date.now();
    const t = theme();
    const running = this.containers.filter((c) => c.state === "running").length;
    const problems = this.containers.filter((c) => isProblem(c, this.oom[c.id])).length;
    const context = this.context && this.context !== "default" ? this.context : null;
    const focused = this.focus.is_focused();
    const counted = this.loaded && !this.error;
    // One of three, the chosen one lit: what's shown, and what else can be.
    const mode = (id, key, label, tip, color) => div().id(id).flex_none().px(6).py(1).rounded(4).text_size(11)
      .text_color(this.mode === key ? (color ?? t.foreground) : (color ?? t.muted))
      .when(this.mode === key, (el) => el.bg(t.hover).font_semibold())
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(color ?? t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); this.setMode(this.mode === key && key === "problems" ? "all" : key, cx); })
      .child(label);
    return v_flex().id("root").size_full().bg(t.chrome).text_color(t.foreground)
      .track_focus(this.focus)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(h_flex().flex_none().h(34).px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().text_size(12.5).child("Containers"))
        .when(Boolean(context), (el) => el.child(div().id("context").flex_shrink(1).min_w(0).truncate().text_size(11)
          .text_color(t.working).tooltip(`docker context: ${context}`).child(context)))
        .child(div().flex_1().min_w(0))
        .child(h_flex().flex_none().gap(1).items_center()
          .child(mode("mode-all", "all", counted ? `all ${this.containers.length}` : "all", "Show every container"))
          .child(mode("mode-running", "running", counted ? `running ${running}` : "running", "Show only running containers"))
          .when((problems > 0 || this.mode === "problems") && !this.error, (el) => el.child(mode("problems", "problems", `⚠ ${problems}`,
            this.mode === "problems" ? "Showing only containers that need attention: click to show all"
              : `${problems} need${problems === 1 ? "s" : ""} attention (unhealthy, restarting or failed): click to show only them`,
            t.blocked))))
        .child(this.button(t, "refresh", "↻", "Refresh now", (cx) => {
          this.refresh(cx, true);
          this.refreshStats(cx);
          this.refreshContext(cx);
          this.refreshDf(cx);
        })))
      .child(div().flex_none().px(8).pt(6)
        .child(Input.new(this.filter).h(26).px(8).rounded(5).border_1().border_color(t.border)
          .text_size(11.5).text_color(t.foreground)))
      .when(Boolean(this.stale) && !this.error, (el) => el.child(div().id("stale").flex_none().mx(8).mt(6).px(8).py(3).rounded(4)
        .text_size(11).text_color(t.working).bg(tint(t.working, 0.12)).tooltip(this.stale)
        .child("Docker didn't answer: this list may be out of date")))
      .child(div().id("list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).p(6)
        .children(this.body(t, focused)))
      .when(this.help, (el) => el.child(this.helpBlock(t)))
      .child(this.footer(t));
  }
}
