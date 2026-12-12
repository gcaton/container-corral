// Docker containers: a live list of this computer's containers, grouped by
// compose project, with start/stop, restart, logs and shell actions.
// Talks to whatever the current docker context points at (`docker context use`).

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, theme, run, notify, window, checking } from "herdr";

const POLL_MS = 4000;
const NO_PROJECT = "\u0000standalone";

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

function parseLabels(text) {
  const labels = {};
  for (const pair of (text ?? "").split(",")) {
    const i = pair.indexOf("=");
    if (i > 0) labels[pair.slice(0, i)] = pair.slice(i + 1);
  }
  return labels;
}

// "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp" → [{ host: "8080", label: "8080→80", tcp: true }]
function parsePorts(text) {
  const seen = new Map();
  for (const m of (text ?? "").matchAll(/:(\d+)->(\d+)\/(tcp|udp)/g)) {
    const tcp = m[3] === "tcp";
    const label = tcp ? `${m[1]}→${m[2]}` : `${m[1]}→${m[2]}/udp`;
    if (!seen.has(label)) seen.set(label, { host: m[1], label, tcp });
  }
  return [...seen.values()];
}

// "Up 2 minutes (unhealthy)" → "unhealthy"; null when there's no healthcheck.
function parseHealth(status) {
  const m = /\((healthy|unhealthy|health: starting)\)/.exec(status ?? "");
  return m ? (m[1] === "health: starting" ? "starting" : m[1]) : null;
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

export default class Containers extends View {
  init(_props, cx) {
    this.containers = [];
    this.error = null;
    this.loaded = false;
    this.loading = false;
    this.showStopped = true;
    this.collapsed = {};
    this.busy = {};
    this.hovered = null;
    this.busyProject = {};
    this.hoveredGroup = null;
    if (checking()) return;
    cx.timer.every(POLL_MS, (cx) => {
      if (window()?.visible === false) return;
      this.refresh(cx);
    });
    this.refresh(cx);
  }

  refresh(cx) {
    if (this.loading) return;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["ps", "-a", "--no-trunc", "--format", "{{json .}}"], { timeout: 10000 });
        if (r.code === 0) {
          this.containers = parse(r.stdout);
          this.error = null;
        } else {
          this.error = r.stderr.trim() || `docker exited with ${r.code}`;
        }
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loaded = true;
      this.loading = false;
      cx.notify();
    });
  }

  act(c, verb, cx) {
    if (this.busy[c.id]) return;
    this.busy[c.id] = verb;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", [verb, c.id], { timeout: 120000 });
        if (r.code !== 0) {
          notify({ title: `docker ${verb} ${c.name} failed`, body: r.stderr.trim(), level: "error" });
        }
      } catch (e) {
        notify({ title: `docker ${verb} ${c.name} failed`, body: String(e?.message ?? e), level: "error" });
      }
      delete this.busy[c.id];
      this.loading = false;
      this.refresh(cx);
    });
  }

  // docker compose v2 finds a project's containers by label, so no compose file is needed.
  actProject(project, verb, cx) {
    if (this.busyProject[project]) return;
    this.busyProject[project] = verb;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("docker", ["compose", "-p", project, verb], { timeout: 300000 });
        if (r.code !== 0) {
          notify({ title: `docker compose ${verb} ${project} failed`, body: r.stderr.trim(), level: "error" });
        }
      } catch (e) {
        notify({ title: `docker compose ${verb} ${project} failed`, body: String(e?.message ?? e), level: "error" });
      }
      delete this.busyProject[project];
      this.loading = false;
      this.refresh(cx);
    });
  }

  openProjectLogs(project) {
    run("tab.new", { name: `logs: ${project}`, argv: ["docker", "compose", "-p", project, "logs", "-f", "--tail", "100"] });
  }

  openLogs(c) {
    run("tab.new", { name: `logs: ${c.name}`, argv: ["docker", "logs", "-f", "--tail", "300", c.id] });
  }

  openShell(c) {
    // bash when the image has it, otherwise sh.
    const script = "command -v bash >/dev/null 2>&1 && exec bash || exec sh";
    run("tab.new", { name: `shell: ${c.name}`, argv: ["docker", "exec", "-it", c.id, "sh", "-c", script] });
  }

  groups() {
    const list = this.showStopped ? this.containers : this.containers.filter((c) => c.state === "running");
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

  button(t, id, label, tip, onClick) {
    return div().id(id).flex_none().px(5).py(1).rounded(4).text_size(11).text_color(t.muted)
      .cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); })
      .child(label);
  }

  row(t, c) {
    const running = c.state === "running";
    const busy = this.busy[c.id];
    const hovered = this.hovered === c.id;
    const label = c.service ?? c.name;
    const actions = h_flex().flex_none().gap(2).items_center()
      .child(running
        ? this.button(t, `stop-${c.id}`, "■", "Stop", (cx) => this.act(c, "stop", cx))
        : this.button(t, `start-${c.id}`, "▶", "Start", (cx) => this.act(c, "start", cx)))
      .child(this.button(t, `restart-${c.id}`, "↻", "Restart", (cx) => this.act(c, "restart", cx)))
      .child(this.button(t, `logs-${c.id}`, "logs", "Follow logs in a new tab", () => this.openLogs(c)))
      .when(running, (el) => el.child(this.button(t, `sh-${c.id}`, "sh", "Open a shell in a new tab", () => this.openShell(c))));

    return v_flex().id(`row-${c.id}`).px(10).py(5).gap(1).rounded(6)
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => { this.hovered = h ? c.id : (this.hovered === c.id ? null : this.hovered); cx.notify(); })
      .on_click(() => this.openLogs(c))
      .child(h_flex().gap(8).items_center()
        .child(busy
          ? div().flex_none().w(8).text_size(10).text_color(t.working).frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)
          : div().id(`dot-${c.id}`).flex_none().size(8).rounded(4).bg(t[dotColor(c)])
            .tooltip(c.health ? `${c.state}, ${c.health}` : c.state))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5)
          .text_color(running ? t.foreground : t.muted).tooltip(c.name).child(label))
        .when(hovered && !busy, (el) => el.child(actions))
        .when(Boolean(busy), (el) => el.child(div().flex_none().text_size(11).text_color(t.working).child(`${busy}…`))))
      .child(h_flex().pl(16).gap(8).text_size(11).text_color(t.dim)
        .child(div().flex_1().min_w(0).truncate().tooltip(c.image).child(c.status))
        .when(c.ports.length > 0, (el) => el.child(h_flex().flex_none().gap(6).text_color(t.muted)
          .children(c.ports.map((p) => this.portLink(t, c, p))))));
  }

  portLink(t, c, p) {
    const el = div().id(`port-${c.id}-${p.label}`).child(p.label);
    if (!p.tcp) return el;
    const url = `http://localhost:${p.host}`;
    return el.cursor_pointer().hover((s) => s.text_color(t.foreground).underline())
      .tooltip(`Open ${url}`)
      .on_click((_e, cx) => { cx.stop_propagation(); cx.open_url(url); });
  }

  group(t, g) {
    const closed = this.collapsed[g.name];
    const up = g.items.filter((c) => c.state === "running").length;
    const compose = g.name !== NO_PROJECT;
    const title = compose ? g.name : "standalone";
    const busy = this.busyProject[g.name];
    const showActions = compose && !busy && this.hoveredGroup === g.name;
    const actions = h_flex().flex_none().gap(2).items_center().font_normal()
      .when(up > 0, (el) => el.child(this.button(t, `gstop-${g.name}`, "■", "Stop project", (cx) => this.actProject(g.name, "stop", cx))))
      .when(up < g.items.length, (el) => el.child(this.button(t, `gstart-${g.name}`, "▶", "Start project", (cx) => this.actProject(g.name, "start", cx))))
      .child(this.button(t, `grestart-${g.name}`, "↻", "Restart project", (cx) => this.actProject(g.name, "restart", cx)))
      .child(this.button(t, `glogs-${g.name}`, "logs", "Follow project logs in a new tab", () => this.openProjectLogs(g.name)));
    return v_flex().gap(1)
      .child(h_flex().id(`g-${g.name}`).px(8).py(4).gap(6).items_center().rounded(4).cursor_pointer()
        .text_size(11).font_semibold().text_color(t.muted).hover((s) => s.text_color(t.foreground))
        .on_hover((h, cx) => { this.hoveredGroup = h ? g.name : (this.hoveredGroup === g.name ? null : this.hoveredGroup); cx.notify(); })
        .on_click((_e, cx) => { this.collapsed[g.name] = !closed; cx.notify(); })
        .child(div().flex_none().w(10).child(closed ? "▸" : "▾"))
        .child(div().flex_1().min_w(0).truncate().child(title))
        .when(showActions, (el) => el.child(actions))
        .when(Boolean(busy), (el) => el.child(h_flex().flex_none().gap(4).font_normal().text_color(t.working)
          .child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90))
          .child(`${busy}…`)))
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
      return div().p(12).text_size(12).text_color(t.dim)
        .child(this.containers.length ? "No running containers" : "No containers");
    }
    return v_flex().gap(8).children(groups.map((g) => this.group(t, g)));
  }

  render(cx) {
    const t = theme();
    const running = this.containers.filter((c) => c.state === "running").length;
    return v_flex().id("root").size_full().bg(t.chrome).text_color(t.foreground)
      .child(h_flex().flex_none().h(34).px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().text_size(12.5).child("Containers"))
        .child(div().text_size(11).text_color(t.dim).child(this.loaded && !this.error ? `${running} running` : ""))
        .child(div().flex_1())
        .child(this.button(t, "toggle-stopped", this.showStopped ? "all" : "running",
          this.showStopped ? "Showing all containers: click to show only running" : "Showing running only: click to show all",
          (cx) => { this.showStopped = !this.showStopped; cx.notify(); }))
        .child(this.button(t, "refresh", "↻", "Refresh now", (cx) => { this.loading = false; this.refresh(cx); })))
      .child(div().id("list").flex_1().min_h(0).overflow_y_scrollbar().p(6).child(this.body(t)));
  }
}
