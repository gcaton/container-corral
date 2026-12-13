// Loads main.js against tests/stub.mjs and builds views with a fake Context.

import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { state, reset } from "./stub.mjs";

const stubUrl = new URL("./stub.mjs", import.meta.url).href;
const source = readFileSync(new URL("../mods/container-corral/main.js", import.meta.url), "utf8")
  .replace(/from "(gpui-kit|gpui-base|herdr)"/g, `from "${stubUrl}"`);
const file = join(mkdtempSync(join(tmpdir(), "container-corral-")), "main.mjs");
writeFileSync(file, source);
const { default: Containers } = await import(pathToFileURL(file).href);

export { state };

// A view plus the Context its handlers get. `settle()` runs spawned work to
// the end; `fire()` runs pending timers.
export function makeView({ focused = false } = {}) {
  reset();
  const pending = [];
  let timers = [];
  const cx = {
    clipboard: null,
    opened: [],
    spawn: (f) => pending.push(f(cx)),
    notify() {},
    stop_propagation() {},
    write_to_clipboard(t) { cx.clipboard = t; },
    open_url(u) { cx.opened.push(u); },
    focus_handle: () => ({ focused, focus() { this.focused = true; }, is_focused() { return this.focused; } }),
    timer: {
      after(ms, f) { const t = { ms, f, dead: false, cancel() { t.dead = true; } }; timers.push(t); return t; },
      every() { return { cancel() {} }; },
    },
  };
  const view = new Containers();
  view.init({}, cx);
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
