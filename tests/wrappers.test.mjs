// The dashboard's terminal names, heartbeat path and tab wrapper scripts. The
// scripts run for real under sh, against a fake `docker` on PATH.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModule } from "./helpers.mjs";

const { termName, hashName, heartbeatPath, wrapperScript } = await loadModule("dashboard.js");

// A fake docker. $FAKE_STATE (a file) holds "running", "stopped" or "missing".
// `logs` prints a marker line with its arguments; `top` prints a process line.
const FAKE = `#!/bin/sh
st=$(cat "$FAKE_STATE")
case "$1" in
  inspect)
    [ "$st" = missing ] && { echo "No such object" >&2; exit 1; }
    if [ "$2" = -f ]; then [ "$st" = running ] && echo true || echo false; else echo '[{}]'; fi ;;
  logs) echo "LOGS $*"; [ "$st" = running ] && sleep 30 ;;
  top) echo "PID CMD" ;;
esac
`;

function setup(state = "running") {
  const dir = mkdtempSync(join(tmpdir(), "corral-wrap-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), FAKE);
  chmodSync(join(bin, "docker"), 0o755);
  const stateFile = join(dir, "state");
  writeFileSync(stateFile, state);
  const hb = join(dir, "hb.alive");
  return { dir, bin, stateFile, hb };
}

// Runs a tab's script; resolves the child, its collected output and an exit promise.
function start(tab, s, name = "shop-api-1") {
  const child = spawn("sh", ["-c", wrapperScript(tab), "sh", s.hb, name], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, FAKE_STATE: s.stateFile, CORRAL_STALE: "2", CORRAL_TICK: "0.2", PAGER: "cat" },
    detached: true, // its own process group, like a terminal's
    stdio: ["pipe", "pipe", "pipe"],
  });
  const run = { child, out: "" };
  child.stdout.on("data", (d) => (run.out += d));
  child.stderr.on("data", (d) => (run.out += d));
  run.exited = new Promise((r) => child.on("exit", () => r(true)));
  return run;
}

const within = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(() => r(false), ms))]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function stop(run) {
  try { process.kill(-run.child.pid, "SIGKILL"); } catch {}
}

test("terminal names fit hc's rules and differ per container and tab", () => {
  const n = termName("shop-api-1", "logs");
  assert.match(n, /^corral-[0-9a-f]{8}-logs$/);
  assert.ok(n.length <= 32);
  assert.notEqual(termName("shop-web-1", "logs"), n);
  assert.notEqual(termName("shop-api-1", "shell"), n);
  assert.equal(hashName("shop-api-1"), hashName("shop-api-1"));
  assert.match(hashName("a-really-long-container-name-that-goes-on-and-on_1"), /^[0-9a-f]{8}$/);
});

test("heartbeat lives under appHome's cache", () => {
  assert.equal(heartbeatPath("x"), `/app/cache/container-corral/${hashName("x")}.alive`);
});

test("a wrapper ends its process group when the heartbeat is missing", async () => {
  const s = setup();
  const run = start("top", s);
  const ended = await within(run.exited, 2000);
  stop(run);
  assert.ok(ended, "still running without a heartbeat");
});

test("a wrapper ends once the heartbeat goes stale", async () => {
  const s = setup();
  writeFileSync(s.hb, "");
  const old = Date.now() / 1000 - 10;
  utimesSync(s.hb, old, old);
  const run = start("top", s);
  const ended = await within(run.exited, 2000);
  stop(run);
  assert.ok(ended, "still running with a stale heartbeat");
});

test("a fresh heartbeat keeps a wrapper alive", async () => {
  const s = setup();
  writeFileSync(s.hb, "");
  const run = start("top", s);
  const touch = setInterval(() => { const now = Date.now() / 1000; utimesSync(s.hb, now, now); }, 200);
  const early = await within(run.exited, 1500);
  clearInterval(touch);
  assert.equal(early, false, "ended although the heartbeat was fresh");
  const ended = await within(run.exited, 4000);
  stop(run);
  assert.ok(ended, "didn't end after the heartbeat stopped");
  assert.match(run.out, /PID CMD/);
});

test("logs prints past output, then waits while the container is stopped", async () => {
  const s = setup("stopped");
  writeFileSync(s.hb, "");
  const touch = setInterval(() => { const now = Date.now() / 1000; utimesSync(s.hb, now, now); }, 200);
  const run = start("logs", s);
  const ended = await within(run.exited, 1000);
  assert.equal(ended, false, "logs ended on its own");
  assert.match(run.out, /LOGS logs -f --tail 300 shop-api-1/);
  assert.match(run.out, /container stopped, waiting for it to start/);
  writeFileSync(s.stateFile, "running");
  await sleep(800);
  clearInterval(touch);
  stop(run);
  assert.match(run.out, /LOGS logs -f --tail 300 --since \S+ shop-api-1/, "follows again from when it stopped");
});

test("logs waits for a missing container and follows it when it appears", async () => {
  const s = setup("missing");
  writeFileSync(s.hb, "");
  const touch = setInterval(() => { const now = Date.now() / 1000; utimesSync(s.hb, now, now); }, 200);
  const run = start("logs", s);
  await sleep(600);
  assert.doesNotMatch(run.out, /LOGS/, "no logs call for a missing container");
  assert.match(run.out, /waiting for it to start/);
  writeFileSync(s.stateFile, "running");
  await sleep(1200);
  clearInterval(touch);
  stop(run);
  assert.match(run.out, /LOGS logs -f --tail 300 shop-api-1/, "follows it once it appears");
});

test("every tab has a script that starts with the heartbeat watch", () => {
  for (const tab of ["logs", "shell", "top", "inspect"]) {
    assert.match(wrapperScript(tab), /kill -TERM 0/, tab);
  }
});
