// Docker containers: a live list of this computer's containers, grouped by
// compose project, with start/stop, restart, logs and shell actions.
// Talks to whatever the current docker context points at (`docker context use`).

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { exec, theme, run, notify, window, checking } from "herdr";

const POLL_MS = 4000;
const STATS_MS = 10000;
// An exit within this long of our own stop/restart is expected, not a crash.
const EXPECTED_EXIT_MS = 30000;
const EVENTS_OVERLAP_S = 30;
// After the window was hidden, exits from at most this long ago are reported.
const EVENTS_MAX_BACKLOG_S = 3600;
// This many exits of one container within LOOP_WINDOW_MS is a crash loop,
// reported once and then muted for LOOP_MUTE_MS.
const LOOP_COUNT = 3;
const LOOP_WINDOW_MS = 60000;
const LOOP_MUTE_MS = 300000;
const CONFIRM_MS = 3000;
// Exits seen within this long of each other become one notification.
const EXIT_BATCH_MS = 10000;
// ...but a batch is never held longer than this.
const EXIT_MAX_WAIT_MS = 30000;
const NO_PROJECT = "\u0000standalone";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

// docker's State → a theme status color.
const STATE_COLOR = {
  running: "done",
  restarting: "working",
  paused: "working",
  created: "idle",
  exited: "dim",
  removing: "working",
  dead: "blocked",
};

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

// "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp"
// → [{ ip: "0.0.0.0", host: "8080", label: "8080→80", tcp: true }, …]
function parsePorts(text) {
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
function remoteHost(endpoint) {
  const m = /^(?:ssh|tcp|https?):\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^:/]+)/.exec(endpoint ?? "");
  if (!m || m[1] === "localhost" || m[1] === "127.0.0.1" || m[1] === "[::1]") return null;
  return m[1];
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

// Dot color: health overrides plain "running" when a healthcheck exists.
function dotColor(c) {
  if (c.state === "running" && c.health === "unhealthy") return "blocked";
  if (c.state === "running" && c.health === "starting") return "working";
  return STATE_COLOR[c.state] ?? "unknown";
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
        project: labels["com.docker.compose.project"] ?? NO_PROJECT,
        service: labels["com.docker.compose.service"],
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

function loadJSON(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
  } catch {
    return fallback;
  }
}

function errText(r, e) {
  return e ? String(e?.message ?? e) : r.stderr.trim() || `exited with ${r.code}`;
}

export default class Containers extends View {
  init(_props, cx) {
    this.containers = [];
    this.stats = {};
    this.context = null;
    this.host = null;
    this.error = null;
    this.loaded = false;
    this.loading = false;
    this.again = false;
    this.statsLoading = false;
    this.statsLoaded = false;
    this.showStopped = loadJSON("containers.showStopped", true);
    this.collapsed = loadJSON("containers.collapsed", {});
    this.busy = {};
    this.busyProject = {};
    this.expectedExit = {};
    this.pendingExits = [];
    this.firstPending = 0;
    this.exitTimer = null;
    // docker events are read in windows: [eventsUntil - overlap, now - 2s).
    this.startedAt = Date.now() / 1000;
    this.eventsUntil = this.startedAt;
    this.eventsLoading = false;
    this.seenEvents = new Map();
    this.dies = {};
    this.muted = {};
    this.unhealthy = {};
    this.confirm = null;
    this.hovered = null;
    this.hoveredGroup = null;
    this.query = "";
    this.filter = InputState.new({ placeholder: "Filter by name, image or project" });
    this.filter.on("change", (_e, cx) => { this.query = this.filter.value().trim().toLowerCase(); cx.notify(); });
    if (checking()) return;
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
      this.refreshEvents(cx);
    });
    cx.timer.every(STATS_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refreshStats(cx);
    });
    this.refresh(cx);
    this.refreshContext(cx);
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
          this.containers = parse(r.stdout);
          this.error = null;
          if (!this.statsLoaded) this.refreshStats(cx);
        } else {
          this.error = errText(r);
        }
      } catch (e) {
        this.error = errText(null, e);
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
    const since = Math.max(this.eventsUntil - EVENTS_OVERLAP_S, this.startedAt, now - EVENTS_MAX_BACKLOG_S);
    if (until <= since) return;
    this.eventsLoading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["events", "--since", since.toFixed(3), "--until", until.toFixed(3),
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
      for (const id of Object.keys(this.expectedExit)) {
        if (Date.now() - this.expectedExit[id] >= EXPECTED_EXIT_MS) delete this.expectedExit[id];
      }
    });
  }

  handleEvents(stdout, cx) {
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
      const a = ev.Actor.Attributes ?? {};
      const c = {
        id,
        name: a.name ?? id.slice(0, 12),
        image: a.image ?? "",
        project: a["com.docker.compose.project"] ?? NO_PROJECT,
        service: a["com.docker.compose.service"],
      };
      const at = ev.timeNano ? ev.timeNano / 1e6 : Date.now();
      if (action === "die") this.onDie({ ...c, code: a.exitCode ?? null }, at, cx);
      else if (action.startsWith("health_status")) this.onHealth(c, action.split(":").pop().trim());
    }
  }

  onDie(c, at, cx) {
    const now = Date.now();
    if (now - (this.expectedExit[c.id] ?? 0) < EXPECTED_EXIT_MS) return;
    if ((this.muted[c.id] ?? 0) > now) return;
    const dies = (this.dies[c.id] ?? []).filter((t) => at - t < LOOP_WINDOW_MS);
    dies.push(at);
    this.dies[c.id] = dies;
    if (dies.length >= LOOP_COUNT) {
      this.pendingExits = this.pendingExits.filter((p) => p.id !== c.id);
      delete this.dies[c.id];
      this.muted[c.id] = now + LOOP_MUTE_MS;
      notify({
        title: `${c.service ?? c.name} is crash looping`,
        body: `Exited ${dies.length} times in a minute${c.code ? `, last with ${c.code}` : ""}. Muted for 5 minutes.`,
        level: "error",
        action: { name: "tab.new", args: this.logsTab(c) },
      });
      return;
    }
    this.pendingExits.push(c);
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
        title: `${c.service ?? c.name} exited${c.code ? ` (${c.code})` : ""}`,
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
  runDocker(busyMap, key, verb, args, what, cx) {
    if (busyMap[key]) return;
    busyMap[key] = verb;
    cx.notify();
    cx.spawn(async (cx) => {
      let r = null;
      let err = null;
      try {
        r = await exec("docker", args, { timeout: 300000 });
      } catch (e) {
        err = e;
      }
      if (err || r.code !== 0) {
        notify({ title: `${verb} ${what} failed`, body: errText(r, err), level: "error" });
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

  logsTab(c) {
    return { name: `logs: ${c.name}`, argv: ["docker", "logs", "-f", "--tail", "300", c.id] };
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

  setShowStopped(value, cx) {
    this.showStopped = value;
    localStorage.setItem("containers.showStopped", JSON.stringify(value));
    cx.notify();
  }

  toggleGroup(name, cx) {
    if (this.collapsed[name]) delete this.collapsed[name];
    else this.collapsed[name] = true;
    localStorage.setItem("containers.collapsed", JSON.stringify(this.collapsed));
    cx.notify();
  }

  matches(c) {
    if (!this.query) return true;
    const project = c.project === NO_PROJECT ? "" : c.project;
    return [c.name, c.service, c.image, project].some((s) => s && s.toLowerCase().includes(this.query));
  }

  groups() {
    const list = this.containers.filter((c) => (this.showStopped || c.state === "running") && this.matches(c));
    const byProject = new Map();
    for (const c of list) {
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

  button(t, id, label, tip, onClick, color) {
    return div().id(id).flex_none().px(5).py(1).rounded(4).text_size(11).text_color(color ?? t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(color ?? t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  spinner(t, verb) {
    return h_flex().flex_none().gap(4).text_size(11).font_normal().text_color(t.working)
      .child(div().frames(SPINNER, 90))
      .child(`${verb}…`);
  }

  rowActions(t, c) {
    const running = c.state === "running";
    const paused = c.state === "paused";
    const rmKey = `rm-${c.id}`;
    const armed = this.confirm === rmKey;
    return h_flex().flex_none().gap(2).items_center()
      .when(running, (el) => el
        .child(this.button(t, `stop-${c.id}`, "■", "Stop", (cx) => this.act(c, "stop", cx)))
        .child(this.button(t, `pause-${c.id}`, "⏸", "Pause", (cx) => this.act(c, "pause", cx))))
      .when(paused, (el) => el.child(this.button(t, `unpause-${c.id}`, "▶", "Unpause", (cx) => this.act(c, "unpause", cx))))
      .when(!running && !paused, (el) => el.child(this.button(t, `start-${c.id}`, "▶", "Start", (cx) => this.act(c, "start", cx))))
      .child(this.button(t, `restart-${c.id}`, "↻", "Restart", (cx) => this.act(c, "restart", cx)))
      .when(!running && !paused, (el) => el.child(this.button(t, rmKey, armed ? "rm?" : "rm",
        armed ? "Click again to remove" : "Remove this container",
        (cx) => { if (this.confirmed(rmKey, cx)) this.act(c, "rm", cx); }, armed ? t.blocked : null)))
      .child(this.button(t, `logs-${c.id}`, "logs", "Follow logs in a new tab", () => this.openLogs(c)))
      .when(running, (el) => el.child(this.button(t, `sh-${c.id}`, "sh", "Open a shell in a new tab", () => this.openShell(c))))
      .child(this.button(t, `inspect-${c.id}`, "i", "Inspect in a new tab", () => this.openInspect(c)));
  }

  row(t, c) {
    const running = c.state === "running";
    const busy = this.busy[c.id];
    const hovered = this.hovered === c.id;
    const label = c.service ?? c.name;
    const stats = running ? this.stats[c.name] : null;

    return v_flex().id(`row-${c.id}`).px(10).py(5).gap(1).rounded(6)
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => {
        this.hovered = h ? c.id : (this.hovered === c.id ? null : this.hovered);
        if (!h && this.confirm === `rm-${c.id}`) this.confirm = null;
        cx.notify();
      })
      .on_click(() => this.openLogs(c))
      .child(h_flex().gap(8).items_center()
        .child(busy
          ? div().flex_none().w(8).text_size(10).text_color(t.working).frames(SPINNER, 90)
          : div().id(`dot-${c.id}`).flex_none().size(8).rounded(4).bg(t[dotColor(c)])
            .tooltip(c.health ? `${c.state}, ${c.health}` : c.state))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5)
          .text_color(running ? t.foreground : t.muted).tooltip(c.name).child(label))
        .when(hovered && !busy, (el) => el.child(this.rowActions(t, c)))
        .when(!hovered && !busy && Boolean(stats), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(stats)))
        .when(Boolean(busy), (el) => el.child(div().flex_none().text_size(11).text_color(t.working).child(`${busy}…`))))
      .child(h_flex().pl(16).gap(8).text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().tooltip(c.image).child(c.status))
        .when(c.ports.length > 0, (el) => el.child(h_flex().flex_none().gap(6).text_color(t.muted)
          .children(c.ports.map((p) => this.portLink(t, c, p))))));
  }

  // Where a published port is reachable from here; null when it isn't.
  portUrl(p) {
    const any = !p.ip || p.ip === "0.0.0.0" || p.ip === "::" || p.ip === "[::]";
    const loopback = /^(127\.|::1$|\[::1\]$|localhost$)/.test(p.ip);
    let host;
    if (this.host) {
      if (loopback) return null; // bound to the remote machine's loopback
      host = any ? this.host : p.ip;
    } else {
      host = any || loopback ? "localhost" : p.ip;
    }
    return `${p.tls ? "https" : "http"}://${host}:${p.host}`;
  }

  portLink(t, c, p) {
    const el = div().id(`port-${c.id}-${p.label}`).child(p.label);
    const url = p.tcp ? this.portUrl(p) : null;
    if (!url) return el;
    return el.cursor_pointer().hover((s) => s.text_color(t.foreground).underline())
      .tooltip(`Open ${url}`)
      .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); });
  }

  groupActions(t, g, up) {
    const stopped = g.items.filter((c) => c.state === "exited" || c.state === "created" || c.state === "dead").length;
    const rmKey = `grm-${g.name}`;
    const armed = this.confirm === rmKey;
    return h_flex().flex_none().gap(2).items_center().font_normal()
      .when(up > 0, (el) => el.child(this.button(t, `gstop-${g.name}`, "■", "Stop project", (cx) => this.actProject(g.name, "stop", cx))))
      .when(up < g.items.length, (el) => el.child(this.button(t, `gstart-${g.name}`, "▶", "Start project", (cx) => this.actProject(g.name, "start", cx))))
      .child(this.button(t, `grestart-${g.name}`, "↻", "Restart project", (cx) => this.actProject(g.name, "restart", cx)))
      .when(stopped > 0, (el) => el.child(this.button(t, rmKey, armed ? "rm?" : "rm",
        armed ? `Click again to remove ${stopped} stopped` : "Remove the project's stopped containers",
        (cx) => { if (this.confirmed(rmKey, cx)) this.actProject(g.name, "rm", cx); }, armed ? t.blocked : null)))
      .child(this.button(t, `glogs-${g.name}`, "logs", "Follow project logs in a new tab", () => this.openProjectLogs(g.name)));
  }

  group(t, g) {
    // While filtering, show every match even in a collapsed group.
    const closed = this.collapsed[g.name] && !this.query;
    const up = g.items.filter((c) => c.state === "running").length;
    const compose = g.name !== NO_PROJECT;
    const title = compose ? g.name : "standalone";
    const busy = this.busyProject[g.name];
    const showActions = compose && !busy && this.hoveredGroup === g.name;
    return v_flex().gap(1)
      .child(h_flex().id(`g-${g.name}`).px(8).py(4).gap(6).items_center().rounded(4).cursor_pointer()
        .text_size(11).font_semibold().text_color(t.muted).hover((s) => s.text_color(t.foreground))
        .on_hover((h, cx) => {
          this.hoveredGroup = h ? g.name : (this.hoveredGroup === g.name ? null : this.hoveredGroup);
          if (!h && this.confirm === `grm-${g.name}`) this.confirm = null;
          cx.notify();
        })
        .on_click((_e, cx) => this.toggleGroup(g.name, cx))
        .child(div().flex_none().w(10).child(closed ? "▸" : "▾"))
        .child(div().flex_1().min_w(0).truncate().child(title))
        .when(showActions, (el) => el.child(this.groupActions(t, g, up)))
        .when(Boolean(busy), (el) => el.child(this.spinner(t, busy)))
        .when(!showActions && !busy, (el) => el.child(div().flex_none().text_color(t.dim).font_normal().child(`${up}/${g.items.length}`))))
      .when(!closed, (el) => el.children(g.items.map((c) => this.row(t, c))));
  }

  body(t) {
    if (this.error) {
      const denied = /permission denied/i.test(this.error);
      return v_flex().p(12).gap(6).text_size(12)
        .child(div().text_color(t.blocked).child(denied ? "No permission to talk to Docker" : "Docker isn't reachable"))
        .child(div().text_color(t.muted).child(denied
          ? "Log out and back in so your docker group membership applies, then reopen this panel."
          : this.error));
    }
    if (!this.loaded) return div().p(12).text_size(12).text_color(t.dim).child("Loading…");
    const groups = this.groups();
    if (groups.length === 0) {
      const why = this.query ? "No matching containers"
        : this.containers.length ? "No running containers" : "No containers";
      return div().p(12).text_size(12).text_color(t.dim).child(why);
    }
    return v_flex().gap(8).children(groups.map((g) => this.group(t, g)));
  }

  render(cx) {
    const t = theme();
    const running = this.containers.filter((c) => c.state === "running").length;
    const context = this.context && this.context !== "default" ? this.context : null;
    return v_flex().id("root").size_full().bg(t.chrome).text_color(t.foreground)
      .child(h_flex().flex_none().h(34).px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_none().font_semibold().text_size(12.5).child("Containers"))
        .child(div().flex_none().text_size(11).text_color(t.dim).child(this.loaded && !this.error ? `${running} running` : ""))
        .child(div().flex_1().min_w(0))
        .when(Boolean(context), (el) => el.child(div().id("context").flex_shrink(1).min_w(0).truncate().text_size(11)
          .text_color(t.working).tooltip(`docker context: ${context}`).child(context)))
        .child(this.button(t, "toggle-stopped", this.showStopped ? "all" : "running",
          this.showStopped ? "Showing all containers: click to show only running" : "Showing running only: click to show all",
          (cx) => this.setShowStopped(!this.showStopped, cx)))
        .child(this.button(t, "refresh", "↻", "Refresh now", (cx) => {
          this.refresh(cx, true);
          this.refreshStats(cx);
          this.refreshContext(cx);
        })))
      .child(div().flex_none().px(8).pt(6)
        .child(Input.new(this.filter).h(26).px(8).rounded(5).border_1().border_color(t.border)
          .text_size(11.5).text_color(t.foreground)))
      .child(div().id("list").flex_1().min_h(0).overflow_y_scrollbar().p(6).child(this.body(t)));
  }
}
