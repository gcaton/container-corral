// Stand-ins for the modules Herdr's runtime provides (gpui-kit, gpui-base,
// herdr), so main.js can run under Node. Elements record what tests need:
// their text, tooltip and handlers, by id.


export const state = {
  els: new Map(), // id → { tip, click, hover }
  texts: [], // every string child, in render order
  notes: [], // notify() calls
  runs: [], // run() calls
  execs: [], // exec() calls
  exec: () => ({ code: 0, stdout: "", stderr: "" }),
  files: new Set(), // paths readTextFile finds
  hcs: [], // hc() calls
  hc: () => ({ code: 0, stdout: "", stderr: "" }),
  overlays: [], // openOverlay() specs
  closed: [], // closeOverlay() ids
  checking: true,
  shared: {}, // setShared() values
  props: {}, // what props() returns: Herdr's layout props for this copy
};

export function reset() {
  stores.clear();
  state.els.clear();
  state.texts.length = 0;
  state.notes.length = 0;
  state.runs.length = 0;
  state.execs.length = 0;
  state.exec = () => ({ code: 0, stdout: "", stderr: "" });
  state.files.clear();
  state.hcs.length = 0;
  state.hc = () => ({ code: 0, stdout: "", stderr: "" });
  state.overlays.length = 0;
  state.closed.length = 0;
  state.checking = true;
  state.shared = {};
  state.props = {};
}

const OWN = Symbol("own");

function element() {
  const own = { kids: [] }; // kids: child elements, in order
  const el = new Proxy(function () {}, {
    get(_t, key) {
      switch (key) {
        case OWN: return own;
        case "rounded": return (n) => { own.rounded = n; return el; };
        case "when": return (cond, f) => (cond ? f(el) : el);
        case "hover": return (f) => (f(el), el);
        case "id": return (id) => { state.els.set(id, own); return el; };
        case "child": return (x) => {
          if (typeof x === "string") state.texts.push(x);
          else if (x?.[OWN]) own.kids.push(x[OWN]);
          return el;
        };
        case "tooltip": return (tip) => { own.tip = tip; return el; };
        case "on_click": return (h) => { own.click = h; return el; };
        case "on_hover": return (h) => { own.hover = h; return el; };
        case "on_mouse_move": return (h) => { own.move = h; return el; };
        case "then": return undefined; // not a promise
        default: return () => el;
      }
    },
  });
  return el;
}

export class View {}
export const div = element;
export const v_flex = element;
export const h_flex = element;
export const Input = { new: element };
export const InputState = {
  new: () => {
    let value = "";
    const handlers = {};
    return {
      focused: false,
      on(event, h) { handlers[event] = h; return true; },
      value: () => value,
      set_value(v) { value = v; },
      focus() { this.focused = true; },
      blur() { this.focused = false; },
      emit(event, cx) { handlers[event]?.({}, cx); },
    };
  },
};

// Paths record nothing: what's drawn is asked of the view (drawnEdges).
function pathBuilder() {
  const b = new Proxy({}, { get: (_t, key) => (key === "build" ? () => ({}) : () => b) });
  return b;
}
export const PathBuilder = { fill: pathBuilder, stroke: pathBuilder };
// Herdr's app window object: measurements and path painting.
globalThis.window = { paint_path: () => element() };

export const ScrollHandle = {
  new: () => ({ items: [], scroll_to_item(i) { this.items.push(i); } }),
};

export const exec = async (cmd, args, opts) => {
  state.execs.push([cmd, ...args]);
  return state.exec(cmd, args, opts);
};
export const hc = async (args) => {
  state.hcs.push(args);
  return state.hc(args);
};
export const openOverlay = (spec) => { state.overlays.push(spec); return `o${state.overlays.length}`; };
export const closeOverlay = (id) => { state.closed.push(id); return null; };
export const appHome = () => "/app";
export const props = () => state.props;
export const shared = (key) => state.shared[key];
export const setShared = (key, value) => { state.shared[key] = value; return null; };
export const theme = () => new Proxy({}, { get: (_t, k) => String(k) });
export const run = (name, args) => { state.runs.push({ name, args }); return null; };
export const notify = (n) => { state.notes.push(n); return String(state.notes.length); };
export const window = () => null;
// true keeps init from starting timers, polls and the nextCommand loop.
export const checking = () => state.checking;
export const readTextFile = async (path) => (state.files.has(path) ? "x" : null);
export const nextCommand = () => new Promise(() => {});

// As in Herdr, views share localStorage only when their mod and props match:
// each props value gets its own store.
const stores = new Map();
const scoped = () => {
  const key = JSON.stringify(state.props ?? {});
  if (!stores.has(key)) stores.set(key, new Map());
  return stores.get(key);
};
globalThis.localStorage = {
  getItem: (k) => (scoped().has(k) ? scoped().get(k) : null),
  setItem: (k, v) => scoped().set(k, String(v)),
};
