// The dashboard window: opening, reusing terminals, closing, and its header.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModule, state } from "./helpers.mjs";
import { reset } from "./stub.mjs";

const { openDashboard, closeDashboard, termName, heartbeatPath } = await loadModule("dashboard.js");

// A fake hc: `ls` lists `live`, `run` answers with `address` (or fails).
function fakeHc({ live = [], address = "t30", fail = null } = {}) {
  state.hc = (args) => {
    if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" };
    if (args[0] === "run") return fail ? { code: 1, stdout: "", stderr: fail } : { code: 0, stdout: JSON.stringify({ address, state: "live" }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("opening starts the logs terminal and a window keyed by name", async () => {
  reset();
  fakeHc();
  assert.equal(await openDashboard("shop-api-1"), "o1");
  const run = state.hcs.find((a) => a[0] === "run");
  assert.deepEqual(run.slice(0, 7), ["run", "--bg", "--json", "--no-parent", "--rm", "--name", termName("shop-api-1", "logs")]);
  assert.deepEqual(run.slice(-2), [heartbeatPath("shop-api-1"), "shop-api-1"]);
  const spec = state.overlays[0];
  assert.equal(spec.kind, "window");
  assert.equal(spec.key, "corral:shop-api-1");
  assert.deepEqual(spec.layout.children[1].content, { terminal: "t30" });
  assert.deepEqual(spec.layout.children[0].content, { mod: "container-corral", props: { dashboard: "shop-api-1", tab: "logs" } });
  const touch = state.execs.findIndex((e) => e[0] === "touch");
  assert.ok(touch >= 0, "touches the heartbeat");
  assert.deepEqual(state.execs[touch], ["touch", heartbeatPath("shop-api-1")]);
});

test("reopening reuses a live terminal instead of starting another", async () => {
  reset();
  fakeHc({ live: [
    { address: "t29", name: termName("shop-api-1", "logs"), state: "finished" },
    { address: "t30", name: termName("shop-api-1", "logs"), state: "live" },
  ] });
  await openDashboard("shop-api-1");
  assert.ok(!state.hcs.some((a) => a[0] === "run"), "no second terminal");
  assert.deepEqual(state.overlays[0].layout.children[1].content, { terminal: "t30" });
});

test("another tab starts that tab's terminal in the same window", async () => {
  reset();
  fakeHc({ address: "t31" });
  await openDashboard("shop-api-1", "shell");
  assert.ok(state.hcs.some((a) => a[0] === "run" && a.includes(termName("shop-api-1", "shell"))));
  assert.equal(state.overlays[0].key, "corral:shop-api-1");
  assert.equal(state.overlays[0].layout.children[0].content.props.tab, "shell");
});

test("a failing hc run notifies and opens no window", async () => {
  reset();
  fakeHc({ fail: "boom" });
  assert.equal(await openDashboard("x"), null);
  assert.equal(state.overlays.length, 0);
  assert.match(state.notes[0].title, /Couldn't open Logs/);
  assert.equal(state.notes[0].body, "boom");
  assert.equal(state.notes[0].level, "error");
});

test("hc throwing (not installed) notifies too", async () => {
  reset();
  state.hc = () => { throw new Error("hc: not found"); };
  assert.equal(await openDashboard("x"), null);
  assert.equal(state.overlays.length, 0);
  assert.match(state.notes[0].body, /hc: not found/);
});

test("closing removes the heartbeat, kills only this container's terminals, closes the window", async () => {
  reset();
  fakeHc({ live: [
    { address: "t30", name: termName("shop-api-1", "logs"), state: "live" },
    { address: "t31", name: termName("shop-api-1", "shell"), state: "live" },
    { address: "t40", name: termName("shop-web-1", "logs"), state: "live" },
    { address: "t9", state: "live" },
  ] });
  await closeDashboard("shop-api-1", "o1");
  assert.deepEqual(state.hcs.filter((a) => a[0] === "kill").map((a) => a[1]).sort(), ["t30", "t31"]);
  assert.ok(state.execs.some((e) => e[0] === "rm" && e.at(-1) === heartbeatPath("shop-api-1")));
  assert.deepEqual(state.closed, ["o1"]);
});
