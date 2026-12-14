// The dashboard's terminal names, heartbeat path and tab wrapper scripts. The
// scripts run for real under sh, against a fake `docker` on PATH.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, chmodSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadModule } from "./helpers.mjs";

const { termName, hashName, heartbeatPath, wrapperScript, tabFile } = await loadModule("dashboard.js");

// A fake docker. $FAKE_STATE (a file) holds "running", "stopped" or "missing".
// `logs` prints a marker line with its arguments; `top` prints a process line.
const FAKE = `#!/bin/sh
st=$(cat "$FAKE_STATE")
case "$1" in
  inspect)
    [ "$st" = missing ] && { echo "No such object" >&2; exit 1; }
    if [ "$2" = -f ] && [ -n "$FAKE_LABELS" ] && case "$3" in *Labels*) true ;; *) false ;; esac; then cat "$FAKE_LABELS"
    elif [ "$2" = -f ]; then [ "$st" = running ] && echo true || echo false
    elif [ "$2" = --format ]; then cat "$FAKE_SUMMARY"
    else echo '[{"Id":"full-json"}]'; fi ;;
  logs) [ -n "$FAKE_CALLS" ] && echo "LOGS $*" >> "$FAKE_CALLS"
    [ -n "$FAKE_LOG_LINES" ] && cat "$FAKE_LOG_LINES"
    echo "LOGS $*"; [ "$st" = running ] && [ -z "$FAKE_LOGS_FAIL" ] && exec sleep 30 ;;
  top)
    [ "$st" = running ] || { echo "Error response from daemon: container 0123abcd is not running" >&2; exit 1; }
    if [ "$3" = -eo ]; then
      [ -n "$FAKE_TOP_PLAIN" ] && { echo "unsupported option" >&2; exit 1; }
      printf '%-20s%-20s%-20s%-20s%-20s%s\n' PID USER %CPU RSS ELAPSED COMMAND \
        2271428 root 3.8 1240 01:02:03 'sh -c i=0; while :; do i=$((i+1)); echo "a very long command line that goes on and on"; done' \
        2271350 www-data 0.9 204800 2-03:04:05 '/sbin/docker-init -- sh'
    else
      echo "PID CMD"
    fi ;;
  diff) [ "$st" = missing ] && { echo "Error: No such container: $2" >&2; exit 1; }; cat "$FAKE_DIFF" ;;
  info) [ -n "$FAKE_NOW" ] && echo "$FAKE_NOW" ;;
  compose) echo "COMPOSE $*" >> "$FAKE_CALLS"; cat "$FAKE_COMPOSE" ;;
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
function start(tab, s, name = "shop-api-1", env = {}) {
  const child = spawn("sh", ["-c", wrapperScript(tab), "sh", s.hb, name], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, FAKE_STATE: s.stateFile, CORRAL_STALE: "2", CORRAL_TICK: "0.2", PAGER: "cat", ...env },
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
  assert.match(n, /^corral-[0-9a-f]{8}-logs-[0-9a-f]{4}$/, "ends with the script's fingerprint");
  assert.ok(termName("a-really-long-container-name-that-goes-on-and-on_1", "inspect").length <= 32);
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
  assert.match(run.out, /PID/);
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

test("logs follows again from the daemon's time, not this machine's", async () => {
  const s = setup("stopped");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("logs", s, "shop-api-1", { FAKE_NOW: "2031-02-03T04:05:06.123456789Z" });
  await sleep(500);
  writeFileSync(s.stateFile, "running");
  await sleep(800);
  clearInterval(touch);
  stop(run);
  assert.match(run.out, /LOGS logs -f --tail 300 --since 2031-02-03T04:05:06\.123456789Z shop-api-1/);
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
  for (const tab of ["logs", "errors", "shell", "top", "inspect", "changes", "compose"]) {
    assert.match(wrapperScript(tab), /kill -TERM 0/, tab);
  }
});

const fresh = (hb) => setInterval(() => { const now = Date.now() / 1000; utimesSync(hb, now, now); }, 100);

test("logs doesn't spin when docker logs fails on a running container", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("logs", s, "shop-api-1", { FAKE_LOGS_FAIL: "1" });
  await sleep(1000);
  clearInterval(touch);
  stop(run);
  const calls = run.out.split("\n").filter((l) => l.startsWith("LOGS")).length;
  assert.ok(calls <= 7, `${calls} docker logs calls in 1 s`);
  assert.doesNotMatch(run.out, /container stopped/, "it isn't stopped");
});

test("a heartbeat stale for one check (say, after a laptop sleep) gets a second chance", async () => {
  const s = setup();
  writeFileSync(s.hb, "");
  const old = Date.now() / 1000 - 60;
  utimesSync(s.hb, old, old);
  const run = start("top", s, "shop-api-1", { CORRAL_TICK: "0.5" });
  await sleep(700); // after the first (stale) check, before the second
  const touch = fresh(s.hb);
  const ended = await within(run.exited, 1000);
  clearInterval(touch);
  stop(run);
  assert.equal(ended, false, "ended on a single stale reading");
});

test("ctrl-c stops what a tab runs, not the tab: logs follows again", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("logs", s);
  await sleep(500);
  process.kill(-run.child.pid, "SIGINT"); // a terminal sends it to the whole foreground group
  const ended = await within(run.exited, 1200);
  clearInterval(touch);
  stop(run);
  assert.equal(ended, false, "ctrl-c ended the wrapper");
  assert.ok(run.out.split("\n").filter((l) => l.startsWith("LOGS")).length >= 2, "follows again");
});

test("processes: compact columns, memory in MB, commands cut to the width", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("top", s, "shop-api-1", { CORRAL_COLS: "60" });
  await sleep(600);
  clearInterval(touch);
  stop(run);
  const lines = run.out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "\n").split("\n").filter((l) => l.trim());
  const header = lines.find((l) => /PID/.test(l));
  assert.match(header, /^\s*PID\s+USER\s+CPU%\s+MEM\s+TIME\s+COMMAND/);
  const row = lines.find((l) => l.includes("2271428"));
  assert.match(row, /2271428\s+root\s+3\.8\s+1\.2M\s+01:02:03\s+sh -c i=0/);
  assert.ok(lines.every((l) => l.length <= 60), "nothing wider than the terminal");
  assert.match(lines.find((l) => l.includes("2271350")), /200M\s+2-03:04:05/);
  assert.match(run.out, /2 processes/);
});

test("processes: falls back to plain docker top when ps options aren't supported", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("top", s, "shop-api-1", { CORRAL_COLS: "60", FAKE_TOP_PLAIN: "1" });
  await sleep(600);
  clearInterval(touch);
  stop(run);
  assert.match(run.out, /PID CMD/);
});

test("processes: a stopped container says so instead of docker's error, and shows them once it starts", async () => {
  const s = setup("stopped");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("top", s, "shop-api-1", { CORRAL_COLS: "60", CORRAL_TOP_S: "0.2" });
  await sleep(500);
  const stopped = run.out;
  writeFileSync(s.stateFile, "running");
  await sleep(600);
  clearInterval(touch);
  stop(run);
  assert.match(stopped, /container isn't running/);
  assert.doesNotMatch(run.out, /Error response from daemon/);
  assert.match(run.out, /2 processes/);
});

test("processes redraws in place instead of clearing the screen", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("top", s, "shop-api-1", { CORRAL_COLS: "60", CORRAL_TOP_S: "0.2" });
  await sleep(700);
  clearInterval(touch);
  stop(run);
  assert.doesNotMatch(run.out, /\x1b\[2J|\x1b\[3J|\x1bc/, "no full clear");
  assert.ok(run.out.split("\x1b[H").length >= 3, "moves home each redraw");
});

const SUMMARY = new URL("./inspect-summary.txt", import.meta.url).pathname;
const plain = (out) => out.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");

test("inspect shows a readable summary: secrets masked, compose labels folded, ports once", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("inspect", s, "shop-api-1", { FAKE_SUMMARY: SUMMARY });
  await sleep(600);
  clearInterval(touch);
  stop(run);
  const out = plain(run.out);
  assert.match(out, /^shop-api-1 {2}c283ddb8251b$/m, "name without docker's leading /");
  assert.match(out, /DB_PASSWORD=••••/);
  assert.match(out, /API_KEY=••••/);
  assert.doesNotMatch(out, /hunter2|abc123/);
  assert.match(out, /Username=app;Password=••••;Port=5432/, "secrets inside connection strings");
  assert.match(out, /postgres:\/\/app:••••@db:5432\/shop/, "passwords in URLs");
  assert.match(out, /User Id=sa;pwd=••••'/, "and in the command line");
  assert.match(out, /run --requirepass •••• --auth-token •••• --db /, "and after a secret-named flag");
  assert.doesNotMatch(out, /hunter[3456]/);
  assert.match(out, /^  TLS_PRIVATE_KEY=••••$/m, "a value with line breaks is masked whole");
  assert.doesNotMatch(out, /MIIEvQ|DB_HOST|END PRIVATE KEY/);
  assert.match(out, /^  MOTD=hello & welcome\n {6}second line password=••••$/m, "other values keep their lines");
  assert.doesNotMatch(out, /hunter(9|1[012])|hunter 12/);
  assert.match(out, /^  unhealthy, failing streak 2$/m);
  assert.match(out, /^  last checks: 0 1 1$/m);
  assert.match(out, /^  last failure: curl: \(7\) Failed to connect to db port 5432: Password=••••$/m);
  assert.doesNotMatch(out, /@check/);
  assert.match(out, /LOG_LEVEL=info/);
  assert.match(out, /herdr\.demo=1/);
  assert.doesNotMatch(out, /com\.docker\.compose\.config-hash/);
  assert.match(out, /\+ 10 com\.docker\.compose\.\* labels/);
  assert.equal(out.match(/→ 3000\/tcp/g).length, 1, "the IPv6 twin of a port is dropped");
  assert.match(out, /full JSON/);
});

test("inspect: j then Enter shows the full JSON in the pager", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("inspect", s, "shop-api-1", { FAKE_SUMMARY: SUMMARY });
  await sleep(400);
  run.child.stdin.write("j\n");
  await sleep(400);
  clearInterval(touch);
  stop(run);
  assert.match(run.out, /full-json/);
});

// The summary's Go template, run by real docker on a container with no
// healthcheck (no .State.Health): docker treats a missing key as an error.
test("the inspect template works on a container without a healthcheck", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const { wrapperScript } = await loadModule("dashboard.js");
  const tpl = wrapperScript("inspect").match(/tpl='([\s\S]*?)'\n/)[1];
  const name = `corral-test-${process.pid}`;
  try {
    execFileSync("docker", ["run", "-d", "--rm", "--name", name, "alpine", "sleep", "60"], { stdio: "ignore" });
  } catch {
    t.skip("no docker here");
    return;
  }
  const sick = `${name}-hc`;
  try {
    const out = execFileSync("docker", ["inspect", "--format", tpl, name], { encoding: "utf8" });
    assert.match(out, /state {6}running/);
    assert.match(out, /no healthcheck/);
    // and one whose check fails, so its log has entries
    execFileSync("docker", ["run", "-d", "--rm", "--name", sick, "--health-cmd", "echo nope; exit 1", "--health-interval", "1s", "alpine", "sleep", "60"], { stdio: "ignore" });
    let out2 = "";
    for (let i = 0; i < 30 && !out2.includes("@check 1"); i++) { // a slow CI runner may take a while
      await sleep(500);
      out2 = execFileSync("docker", ["inspect", "--format", tpl, sick], { encoding: "utf8" });
    }
    assert.match(out2, /@check 1 "nope\\n"/);
  } finally {
    execFileSync("docker", ["rm", "-f", name, sick], { stdio: "ignore" });
  }
});

const file = (s, name, text) => { const f = join(s.dir, name); writeFileSync(f, text); return f; };

test("errors shows only error and warning lines, colored, and re-follows after a stop", async () => {
  const s = setup("stopped");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const lines = file(s, "lines", "GET / 200\nWARN slow query\nERROR db down\npanic: oops\nINFO fine\nTraceback (most recent call last):\n");
  const calls = file(s, "calls", "");
  const run = start("errors", s, "shop-api-1", { FAKE_LOG_LINES: lines, FAKE_CALLS: calls });
  await sleep(500);
  writeFileSync(s.stateFile, "running");
  await sleep(800);
  clearInterval(touch);
  stop(run);
  const out = plain(run.out);
  for (const l of ["WARN slow query", "ERROR db down", "panic: oops", "Traceback"]) assert.match(out, new RegExp(l.replace(/[()]/g, "\\$&")));
  assert.doesNotMatch(out, /GET \/ 200|INFO fine|^LOGS/m);
  assert.match(run.out, /\x1b\[31mERROR db down/, "errors in red");
  assert.match(run.out, /\x1b\[33mWARN slow query/, "warnings in yellow");
  assert.match(out, /waiting for it to start/);
  const followed = readFileSync(calls, "utf8");
  assert.match(followed, /LOGS logs -f --tail 2000 shop-api-1/);
  assert.match(followed, /LOGS logs -f --tail 2000 --since \S+ shop-api-1/, "follows again from when it stopped");
});

test("changes counts what was added, changed and deleted, and lists them", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = start("changes", s, "shop-api-1", { FAKE_DIFF: file(s, "diff", "C /tmp\nA /tmp/cache.db\nA /tmp/x.log\nD /etc/motd\n") });
  await sleep(500);
  clearInterval(touch);
  stop(run);
  const out = plain(run.out);
  assert.match(out, /2 added, 1 changed, 1 deleted/);
  assert.match(out, /\+ \/tmp\/cache\.db/);
  assert.match(out, /- \/etc\/motd/);
});

test("compose shows the service's config with secrets masked", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  mkdirSync(join(s.dir, "proj"));
  const yml = file(s, "proj/compose.yml", "services: {}\n");
  const over = file(s, "proj/compose.override.yml", "services: {}\n");
  const labels = file(s, "labels", `shop|${join(s.dir, "proj")}|${yml},${over}||api\n`);
  const calls = file(s, "calls", "");
  const config = file(s, "config", "services:\n  api:\n    command: redis-server --requirepass hunter9\n    environment:\n      DB_PASSWORD: hunter7\n      DATABASE_URL: postgres://app:hunter8@db/shop\n      TLS_PRIVATE_KEY: |-\n        -----BEGIN PRIVATE KEY-----\n        MIIEvQhunter10\n\n        -----END PRIVATE KEY-----\n      LOG_LEVEL: info\n    image: shop-api\n");
  const run = start("compose", s, "shop-api-1", { FAKE_LABELS: labels, FAKE_CALLS: calls, FAKE_COMPOSE: config });
  await sleep(500);
  clearInterval(touch);
  stop(run);
  const out = plain(run.out);
  assert.match(readFileSync(calls, "utf8"), new RegExp(`COMPOSE compose -p shop --project-directory \\S+proj -f \\S+compose\\.yml -f \\S+compose\\.override\\.yml --profile \\* config api`));
  assert.match(out, /DB_PASSWORD: ••••/);
  assert.match(out, /postgres:\/\/app:••••@db/);
  assert.match(out, /LOG_LEVEL: info/);
  assert.match(out, /TLS_PRIVATE_KEY: ••••\n {6}LOG_LEVEL: info\n {4}image: shop-api/, "a block scalar is hidden with its key");
  assert.match(out, /--requirepass ••••/);
  assert.doesNotMatch(out, /hunter|MIIEvQ|PRIVATE KEY-/);
});

test("compose explains when the files aren't on this machine", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const labels = file(s, "labels", "shop|/nowhere|/nowhere/compose.yml||api\n");
  const run = start("compose", s, "shop-api-1", { FAKE_LABELS: labels, FAKE_CALLS: file(s, "calls", ""), FAKE_COMPOSE: file(s, "c", "") });
  await sleep(500);
  clearInterval(touch);
  stop(run);
  assert.match(plain(run.out), /\/nowhere\/compose\.yml isn't on this machine/);
});

test("ctrl-c in Errors stops the pipe, not the tab, and it follows again", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const calls = file(s, "calls", "");
  const run = start("errors", s, "shop-api-1", { FAKE_CALLS: calls, FAKE_LOG_LINES: file(s, "lines", "ERROR one\n") });
  await sleep(500);
  process.kill(-run.child.pid, "SIGINT");
  const ended = await within(run.exited, 1200);
  clearInterval(touch);
  stop(run);
  assert.equal(ended, false, "ctrl-c ended the wrapper");
  assert.ok(readFileSync(calls, "utf8").split("\n").filter((l) => l.startsWith("LOGS")).length >= 2, "follows again");
});

// The view terminal: one per window, running whichever tab its tab file names.
function startView(s, tab, env = {}) {
  const tf = join(s.dir, "tab");
  writeFileSync(tf, tab);
  const child = spawn("sh", ["-c", wrapperScript("view"), "sh", s.hb, "shop-api-1", tf], {
    env: { ...process.env, PATH: `${s.bin}:${process.env.PATH}`, FAKE_STATE: s.stateFile, CORRAL_STALE: "2", CORRAL_TICK: "0.2", PAGER: "cat", ...env },
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const run = { child, out: "", tf };
  child.stdout.on("data", (d) => (run.out += d));
  child.stderr.on("data", (d) => (run.out += d));
  run.exited = new Promise((r) => child.on("exit", () => r(true)));
  return run;
}

test("the view terminal switches tabs when its tab file changes, ending what ran", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const calls = file(s, "calls", "");
  const run = startView(s, "logs", { FAKE_CALLS: calls, FAKE_DIFF: file(s, "diff", "C /tmp\nA /tmp/a\nA /tmp/b\nD /etc/motd\n") });
  await sleep(500);
  assert.match(run.out, /LOGS logs -f --tail 300 shop-api-1/, "starts on its file's tab");
  writeFileSync(run.tf, "changes");
  await sleep(700);
  assert.match(plain(run.out), /2 added, 1 changed, 1 deleted/, "switched to Changes");
  assert.match(run.out, /\x1b\[3J/, "with a clean screen");
  writeFileSync(run.tf, "top");
  await sleep(700);
  const ended = await within(run.exited, 10);
  clearInterval(touch);
  stop(run);
  assert.equal(ended, false, "switching never ends the terminal");
  assert.match(plain(run.out), /processes, busiest first/, "and on to Processes");
});

test("the view terminal still ends once the heartbeat goes stale", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const run = startView(s, "logs");
  const ended = await within(run.exited, 8000);
  stop(run);
  assert.equal(ended, true);
});

test("an unknown tab in the file shows Logs", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const touch = fresh(s.hb);
  const run = startView(s, "bogus");
  await sleep(500);
  clearInterval(touch);
  stop(run);
  assert.match(run.out, /LOGS logs -f --tail 300 shop-api-1/);
});

test("the tab file lives beside the heartbeat", () => {
  assert.equal(tabFile("x"), `/app/cache/container-corral/${hashName("x")}.tab`);
});

test("logs wrap long lines at the terminal's width, continuations indented behind ↳", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const lines = join(s.dir, "lines");
  const long = "127.0.0.1 - - [14/Dec/2026:20:16:21 +0000] \"GET / HTTP/2.0\" 200 17275 \"-\" \"curl/8.23.0\" \"-\"";
  writeFileSync(lines, `${long}\n\x1b[32mgreen é ${"x".repeat(50)}\x1b[0m\nshort\n`);
  const touch = fresh(s.hb);
  const run = start("logs", s, "shop-api-1", { CORRAL_COLS: "40", FAKE_LOG_LINES: lines, FAKE_LOGS_FAIL: "1" });
  await sleep(600);
  clearInterval(touch);
  stop(run);
  const visible = (l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  const out = run.out.split("\n").map(visible);
  assert.ok(out.every((l) => [...l].length <= 39), "nothing reaches the last column");
  assert.doesNotMatch(run.out, /dev\/tty/, "no complaint without a terminal");
  const first = out.findIndex((l) => l.startsWith("127.0.0.1"));
  assert.match(out[first + 1], /^↳ /, "the continuation is indented");
  assert.equal(out.slice(first, first + 3).map((l, i) => (i ? l.slice(2) : l)).join(""), long, "nothing lost");
  assert.ok(out.some((l) => l === "short"), "a short line stays as it is");
  assert.match(run.out, /\x1b\[32mgreen é x+\n\x1b\[2m↳/, "colour codes and é intact");
});

test("logs print the tail again when the terminal's width changes", async () => {
  const s = setup("running");
  writeFileSync(s.hb, "");
  const cols = join(s.dir, "hb.cols"); // beside the heartbeat; no tty here to overwrite it
  writeFileSync(cols, "100\n");
  const lines = join(s.dir, "lines");
  writeFileSync(lines, `${"y".repeat(70)}\n`);
  const touch = fresh(s.hb);
  const run = start("logs", s, "shop-api-1", { FAKE_LOG_LINES: lines });
  await sleep(500);
  const before = run.out;
  writeFileSync(cols, "50\n");
  await sleep(1800);
  clearInterval(touch);
  stop(run);
  const visible = (l) => l.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  assert.ok(before.split("\n").map(visible).includes("y".repeat(70)), "fits at 100");
  const after = run.out.slice(before.length);
  assert.match(after, /\x1b\[2J/, "clears the screen");
  assert.match(after, /LOGS logs -f --tail 300 shop-api-1/, "the whole tail again, not --since");
  assert.ok(after.split("\n").map(visible).includes("y".repeat(49)), "wrapped at 50");
});
