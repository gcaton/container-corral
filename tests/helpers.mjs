// Loads main.js against tests/stub.mjs and builds views with a fake Context.

import { readFileSync, writeFileSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { state, reset } from "./stub.mjs";

const stubUrl = new URL("./stub.mjs", import.meta.url).href;
const modDir = new URL("../mods/container-corral/", import.meta.url);
const dir = mkdtempSync(join(tmpdir(), "container-corral-"));
// Every module of the mod, imports of Herdr's modules pointed at the stub.
for (const name of readdirSync(modDir).filter((f) => f.endsWith(".js"))) {
  const source = readFileSync(new URL(name, modDir), "utf8")
    .replace(/from "(gpui-kit|gpui-base|herdr)"/g, `from "${stubUrl}"`);
  writeFileSync(join(dir, name), source);
}
const { default: Containers } = await import(pathToFileURL(join(dir, "main.js")).href);

// Imports another of the mod's files, e.g. "dashboard.js".
export function loadModule(name) {
  return import(pathToFileURL(join(dir, name)).href);
}

export { state };

// A view plus the Context its handlers get. `settle()` runs spawned work to
// the end; `fire()` runs pending timers.
// A fake Context plus the helpers tests drive views with. `settle()` runs
// spawned work to the end; `fire()` runs pending one-shot timers;
// `tick()` runs every repeating timer once.
function harness(view, props, { focused = false } = {}) {
  const pending = [];
  let timers = [];
  const every = [];
  const cx = {
    clipboard: null,
    opened: [],
    stopped: 0,
    spawn: (f) => pending.push(f(cx)),
    notify() {},
    stop_propagation() { cx.stopped++; },
    write_to_clipboard(t) { cx.clipboard = t; },
    open_url(u) { cx.opened.push(u); },
    focus_handle: () => ({ focused, focus() { this.focused = true; }, is_focused() { return this.focused; } }),
    timer: {
      after(ms, f) { const t = { ms, f, dead: false, cancel() { t.dead = true; } }; timers.push(t); return t; },
      every(ms, f) { every.push({ ms, f }); return { cancel() {} }; },
    },
  };
  view.init(props, cx);
  return {
    view,
    cx,
    async settle() {
      while (pending.length) await Promise.all(pending.splice(0));
    },
    fire() {
      const due = timers;
      timers = [];
      for (const t of due) if (!t.dead) t.f(cx);
    },
    tick() {
      for (const t of every) t.f(cx);
    },
    render() {
      state.els.clear();
      state.texts.length = 0;
      view.render(cx);
      return { texts: state.texts, els: state.els };
    },
    click(id, modifiers = {}) {
      const el = state.els.get(id);
      if (!el?.click) throw new Error(`nothing clickable with id ${id}`);
      el.click({ click_count: 1, modifiers: { shift: false, control: false, alt: false, platform: false, ...modifiers } }, cx);
    },
    key(key, extra = {}) {
      view.onKey({ key, modifiers: { shift: false, control: false, alt: false, platform: false }, ...extra }, cx);
    },
  };
}

// A panel view.
// `props` are what Herdr's props() gives this copy; init() itself gets none,
// as in Herdr.
export function makeView({ focused = false, props = {} } = {}) {
  reset();
  state.props = props;
  return harness(new Containers(), undefined, { focused });
}

// A dashboard header. `keep` leaves the stub's state (and localStorage) as it
// is, as when Herdr rebuilds the header on a tab switch. `live` lets init start
// its timers and first fetches (checking() false).
export async function makeDashboard(props, { keep = false, live = false } = {}) {
  if (!keep) reset();
  state.checking = !live;
  state.props = props;
  const { Dashboard } = await loadModule("dashboard.js");
  return harness(new Dashboard(), undefined);
}

// A connectivity graph window. `live` as for makeDashboard.
export async function makeGraph(props, { live = false } = {}) {
  reset();
  state.checking = !live;
  state.props = props;
  const { Graph } = await loadModule("graph.js");
  const t = harness(new Graph(), undefined);
  t.hover = (id, on = true) => {
    const el = state.els.get(id);
    if (!el?.hover) throw new Error(`nothing hoverable with id ${id}`);
    el.hover(on, t.cx);
  };
  return t;
}

// One `docker ps --format '{{json .}}'` line.
export function psLine({ id, name = id, image = "img", state: st = "running", status = "Up 1 minute", ports = "", labels = "" }) {
  return JSON.stringify({ ID: id, Names: name, Image: image, State: st, Status: status, Ports: ports, Labels: labels });
}

// One `docker events --format '{{json .}}'` line.
export function event(action, name, { at = Date.now(), code, labels = {} } = {}) {
  return JSON.stringify({
    Type: "container",
    Action: action,
    timeNano: at * 1e6,
    Actor: { ID: `${name}-id`, Attributes: { name, image: "img", exitCode: code, ...labels } },
  });
}

// Feeds `docker ps` output through refresh().
export async function load(t, lines) {
  const ps = lines.join("\n");
  state.exec = (cmd, args) => ({ code: 0, stdout: args[0] === "ps" ? ps : "", stderr: "" });
  t.view.refresh(t.cx);
  await t.settle();
}
