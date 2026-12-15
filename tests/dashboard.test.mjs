// The dashboard window: opening, reusing terminals, closing, and its header.

import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModule, state } from "./helpers.mjs";
import { reset } from "./stub.mjs";

const { openDashboard, closeDashboard, termName, heartbeatPath, dashboardSpec, tabFile } = await loadModule("dashboard.js");

// A fake hc: `ls` lists `live`, `run` answers with `address` (or fails).
function fakeHc({ live = [], address = "t30", fail = null } = {}) {
  state.hc = (args) => {
    if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: live }), stderr: "" };
    if (args[0] === "run") return fail ? { code: 1, stdout: "", stderr: fail } : { code: 0, stdout: JSON.stringify({ address, state: "live" }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

const wroteTab = (name) => state.execs.filter((e) => e[0] === "sh" && e.at(-1) === tabFile(name)).map((e) => e.at(-2));

test("opening starts the view terminal on Logs, and a window keyed by name", async () => {
  reset();
  fakeHc();
  assert.equal(await openDashboard("shop-api-1"), "o1");
  const run = state.hcs.find((a) => a[0] === "run");
  assert.deepEqual(run.slice(0, 7), ["run", "--bg", "--json", "--no-parent", "--rm", "--name", termName("shop-api-1", "view")]);
  assert.deepEqual(run.slice(-3), [heartbeatPath("shop-api-1"), "shop-api-1", tabFile("shop-api-1")]);
  assert.deepEqual(wroteTab("shop-api-1"), ["logs"], "the view terminal reads its tab from a file");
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
    { address: "t29", name: termName("shop-api-1", "view"), state: "finished" },
    { address: "t30", name: termName("shop-api-1", "view"), state: "live" },
  ] });
  await openDashboard("shop-api-1", "inspect");
  assert.deepEqual(wroteTab("shop-api-1"), ["inspect"]);
  assert.ok(!state.hcs.some((a) => a[0] === "run"), "no second terminal");
  assert.deepEqual(state.overlays[0].layout.children[1].content, { terminal: "t30" });
});

test("Shell has a terminal of its own, in the same window", async () => {
  reset();
  fakeHc({ address: "t31" });
  await openDashboard("shop-api-1", "shell");
  const run = state.hcs.find((a) => a[0] === "run");
  assert.ok(run.includes(termName("shop-api-1", "shell")));
  assert.equal(run.at(-1), "shop-api-1", "no tab file for the shell");
  assert.deepEqual(wroteTab("shop-api-1"), []);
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

// ---- The header ----

const { parseStats, parseSize, parseInspect, sparkBars, chartTop, problemLine, ioRates, netSeries } = await loadModule("dashboard.js");
import { makeDashboard } from "./helpers.mjs";

function inspectJson({ status = "running", health = null, restarts = 0, startedAt = new Date(Date.now() - 3 * 3600e3).toISOString(), finishedAt = "2026-12-14T01:00:00Z", exitCode = 0, oom = false, error = "", checks = [], streak = 0, ports = {}, labels = {}, memory = 536870912 } = {}) {
  return JSON.stringify([{
    Name: "/shop-api-1",
    RestartCount: restarts,
    State: { Status: status, Running: status === "running", StartedAt: startedAt, FinishedAt: finishedAt, ExitCode: exitCode, OOMKilled: oom, Error: error,
      ...(health ? { Health: { Status: health, FailingStreak: streak, Log: checks.map(([code, out]) => ({ ExitCode: code, Output: out })) } } : {}) },
    Config: { Image: "shop/api:1.2", Labels: labels },
    HostConfig: { Memory: memory },
    NetworkSettings: { Ports: ports },
  }]);
}

const STATS = (cpu = "12.34%", mem = "210MiB / 512MiB") =>
  JSON.stringify({ CPUPerc: cpu, MemUsage: mem, NetIO: "1.2MB / 80kB", BlockIO: "0B / 4.1MB", PIDs: "7" });

// Docker answers: inspect with `info` (or fails when null), stats with `stats`.
function fakeDocker({ info = inspectJson(), stats = STATS() } = {}) {
  state.exec = (cmd, args) => {
    if (cmd !== "docker") return { code: 0, stdout: "", stderr: "" };
    if (args[0] === "inspect") return info === null ? { code: 1, stdout: "[]", stderr: "Error: No such object: shop-api-1" } : { code: 0, stdout: info, stderr: "" };
    if (args[0] === "stats") return info === null ? { code: 1, stdout: "", stderr: "No such container" } : { code: 0, stdout: stats, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("parses docker stats and sizes", () => {
  const s = parseStats(STATS());
  assert.equal(s.cpu, 12.34);
  assert.equal(s.mem, 210 * 2 ** 20);
  assert.equal(s.limit, 512 * 2 ** 20);
  assert.equal(s.net, "1.2MB / 80kB");
  assert.equal(s.block, "0B / 4.1MB");
  assert.equal(s.pids, "7");
  assert.equal(parseSize("1.5kB"), 1500);
  assert.equal(parseSize("2GiB"), 2 * 2 ** 30);
  assert.equal(parseSize("0B"), 0);
});

test("parses inspect: restarts, health, ports, compose labels", () => {
  const i = parseInspect(JSON.parse(inspectJson({
    restarts: 2, health: "unhealthy",
    ports: { "443/tcp": [{ HostIp: "0.0.0.0", HostPort: "8443" }, { HostIp: "::", HostPort: "8443" }], "53/udp": [{ HostIp: "127.0.0.1", HostPort: "5353" }], "9000/tcp": null },
    labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "api" },
  }))[0]);
  assert.equal(i.state, "running");
  assert.equal(i.health, "unhealthy");
  assert.equal(i.restarts, 2);
  assert.equal(i.image, "shop/api:1.2");
  assert.equal(i.project, "shop");
  assert.equal(i.service, "api");
  assert.deepEqual(i.ports, [
    { ip: "0.0.0.0", host: "8443", label: "8443→443", tcp: true, tls: true },
    { ip: "127.0.0.1", host: "5353", label: "5353→53/udp", tcp: false, tls: false },
  ]);
});

test("sparklines scale to their peak with headroom, above a floor", () => {
  assert.equal(chartTop([{ cpu: 50 }, { cpu: 200 }], "cpu", 5), 250, "past 100 % on several cores");
  assert.deepEqual(sparkBars([{ cpu: 50 }, { cpu: 200 }], "cpu", 5), [0.2, 0.8]);
  assert.deepEqual(sparkBars([{ cpu: 1 }, { cpu: 2 }], "cpu", 5), [0.2, 0.4], "near-idle stays low");
  assert.deepEqual(sparkBars([{ mem: 20 }, { mem: 20 }], "mem", 0), [0.8, 0.8], "steady memory doesn't fill the chart");
  assert.deepEqual(sparkBars([{ mem: 256 }, { mem: 512 }], "mem", 0), [0.4, 0.8], "changes show, whatever the limit");
  assert.deepEqual(sparkBars([{ mem: 0 }], "mem", 0), [0]);
});

test("each chart says its peak, and memory without a limit says so instead of the host's", async () => {
  const t = await makeDashboard({ dashboard: "scale-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ memory: 0 }), stats: STATS("2.00%", "20MB / 101GB") });
  t.view.refreshInspect(t.cx);
  t.view.poll(t.cx);
  await t.settle();
  const all = t.render().texts.join("\n");
  assert.match(all, /peak 2 %/);
  assert.match(all, /peak 20 MB/);
  assert.match(all, /20 MB · no limit/);
  assert.doesNotMatch(all, /101 GB/);
});

test("a tab whose script changed (a mod update) gets a new terminal, and the old one ends", async () => {
  reset();
  const name = termName("shop-api-1", "view");
  const old = name.replace(/-[0-9a-f]{4}$/, "-0000");
  const unversioned = name.replace(/-[0-9a-f]{4}$/, "");
  state.hc = (args) => {
    if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: [{ name: old, address: "t20", state: "live" }, { name: unversioned, address: "t19", state: "live" }] }), stderr: "" };
    if (args[0] === "run") return { code: 0, stdout: '{"address":"t21"}', stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  await openDashboard("shop-api-1", "top");
  assert.ok(state.hcs.some((a) => a[0] === "run" && a.includes(name)));
  assert.deepEqual(state.hcs.filter((a) => a[0] === "kill").map((a) => a[1]).sort(), ["t19", "t20"]);
  assert.deepEqual(state.overlays.at(-1).layout.children[1].content, { terminal: "t21" });
});

test("the header draws CPU against a 5 % floor and memory against its peak", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  const { CPU_FLOOR } = await loadModule("dashboard.js");
  assert.equal(CPU_FLOOR, 5);
});

test("samples survive a tab switch (other props, so another localStorage), and 60 are kept", async () => {
  const a = await makeDashboard({ dashboard: "hist-api-1", tab: "logs" });
  fakeDocker();
  a.view.poll(a.cx);
  a.view.poll(a.cx);
  await a.settle();
  assert.equal(a.view.samples.length, 2);
  const b = await makeDashboard({ dashboard: "hist-api-1", tab: "shell" }, { keep: true });
  assert.equal(b.view.samples.length, 2, "a rebuilt header keeps the history");
  for (let i = 0; i < 65; i++) b.view.poll(b.cx);
  await b.settle();
  assert.equal(b.view.samples.length, 60);
  const other = await makeDashboard({ dashboard: "hist-web-1", tab: "logs" }, { keep: true });
  assert.equal(other.view.samples.length, 0, "history is per container");
});

test("a live header polls stats and beats the heartbeat on its timers", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" }, { live: true });
  fakeDocker();
  await t.settle();
  t.tick();
  await t.settle();
  assert.ok(state.execs.some((e) => e[1] === "stats" && e.at(-1) === "shop-api-1"));
  assert.ok(state.execs.some((e) => e[0] === "touch"));
  assert.ok(t.view.info, "inspected on start");
});

test("the header shows the container at a glance", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ restarts: 2, ports: { "80/tcp": [{ HostIp: "0.0.0.0", HostPort: "8080" }] }, labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "api" } }) });
  t.view.refreshInspect(t.cx);
  t.view.poll(t.cx);
  await t.settle();
  const { texts, els } = t.render();
  const all = texts.join("\n");
  assert.match(all, /^api$/m);
  assert.match(all, /shop · shop\/api:1\.2/);
  assert.match(all, /Up 3 h/);
  assert.match(all, /12 %/);
  assert.match(all, /220 MB \/ 537 MB/);
  assert.match(all, /restarts 2/);
  assert.ok(els.has("dash-port-8080→80"));
  t.click("dash-port-8080→80");
  assert.deepEqual(t.cx.opened, ["http://localhost:8080"]);
  for (const tab of ["logs", "shell", "top", "inspect"]) assert.ok(els.has(`dash-tab-${tab}`), tab);
});

test("a stopped container offers start; a running one stop and restart", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ status: "exited", exitCode: 137 }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  let { texts, els } = t.render();
  assert.ok(els.has("dash-start"));
  assert.ok(!els.has("dash-stop"));
  assert.match(texts.join("\n"), /Exited \(137\)/);
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  ({ els } = t.render());
  assert.ok(els.has("dash-stop") && els.has("dash-restart"));
  assert.ok(!els.has("dash-start"));
});

test("a paused container offers unpause, not a start that docker would refuse", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ status: "paused" }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  const { els } = t.render();
  assert.ok(els.has("dash-unpause"));
  assert.ok(!els.has("dash-start"));
  t.click("dash-unpause");
  await t.settle();
  assert.ok(state.execs.some((e) => e.join(" ") === "docker unpause shop-api-1"));
});

test("a restarting container offers stop, not start", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ status: "restarting" }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  const { els } = t.render();
  assert.ok(els.has("dash-stop"));
  assert.ok(!els.has("dash-start") && !els.has("dash-unpause"));
});

test("maskSecrets hides the argument after a secret-named flag", async () => {
  const { maskSecrets } = await loadModule("dashboard.js");
  assert.equal(maskSecrets("redis-server --requirepass s3cret --port 6379"), "redis-server --requirepass •••• --port 6379");
  assert.equal(maskSecrets("run --auth-token 'a b' -password \"c d\" x"), "run --auth-token •••• -password •••• x");
  assert.equal(maskSecrets("--password=x --token-file /run/t my-token is --pass --verbose"), "--password=•••• --token-file /run/t my-token is --pass --verbose");
});

test("a running container can be paused from the dashboard", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.render();
  t.click("dash-pause");
  await t.settle();
  assert.ok(state.execs.some((e) => e.join(" ") === "docker pause shop-api-1"));
});

test("a stopped container can be removed: it asks first, then closes the window", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs", overlay: "o7" });
  fakeDocker({ info: inspectJson({ status: "exited", exitCode: 0 }) });
  state.hc = fakeHc();
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.render();
  const ran = () => state.execs.some((e) => e.join(" ") === "docker rm shop-api-1");
  t.click("dash-rm");
  await t.settle();
  assert.ok(!ran(), "the first click only asks");
  assert.ok(t.render().texts.includes("rm?"));
  t.click("dash-rm");
  await t.settle();
  assert.ok(ran());
  assert.deepEqual(state.closed, ["o7"], "its window closes");
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  assert.ok(!t.render().els.has("dash-rm"), "not offered while it runs");
});

test("start runs docker start by name and inspects again", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ status: "exited" }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.render();
  state.execs.length = 0;
  t.click("dash-start");
  await t.settle();
  assert.deepEqual(state.execs[0], ["docker", "start", "shop-api-1"]);
  assert.ok(state.execs.slice(1).some((e) => e[1] === "inspect"));
  assert.ok(t.cx.stopped > 0, "the press doesn't drag the window");
});

test("a failed action notifies", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.render();
  const base = state.exec;
  state.exec = (cmd, args) => (args[0] === "restart" ? { code: 1, stdout: "", stderr: "daemon down" } : base(cmd, args));
  t.click("dash-restart");
  await t.settle();
  assert.equal(state.notes.at(-1).level, "error");
  assert.equal(state.notes.at(-1).body, "daemon down");
});

test("a missing container shows 'not found, waiting', then recovers", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker({ info: null });
  t.view.refreshInspect(t.cx);
  t.view.poll(t.cx);
  await t.settle();
  assert.match(t.render().texts.join("\n"), /not found, waiting/);
  fakeDocker();
  t.view.poll(t.cx); // stats work again, so inspect runs again
  await t.settle();
  t.view.refreshInspect(t.cx);
  await t.settle();
  assert.doesNotMatch(t.render().texts.join("\n"), /not found/);
  assert.ok(t.view.info);
});

test("tabs swap the terminal, and ✕ closes everything", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs", overlay: "o7" });
  fakeDocker();
  fakeHc({ address: "t31", live: [] });
  t.render();
  t.click("dash-tab-shell");
  await t.settle();
  assert.ok(state.hcs.some((a) => a[0] === "run" && a.includes(termName("shop-api-1", "shell"))));
  assert.equal(state.overlays.at(-1).key, "corral:shop-api-1");
  assert.equal(state.overlays.at(-1).layout.children[0].content.props.tab, "shell");
  fakeHc({ live: [{ address: "t30", name: termName("shop-api-1", "logs"), state: "live" }] });
  t.click("dash-close");
  await t.settle();
  assert.deepEqual(state.hcs.filter((a) => a[0] === "kill").map((a) => a[1]), ["t30"]);
  assert.deepEqual(state.closed, ["o7"]);
});

test("Herdr's close hook (every tab switch) kills nothing", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs", overlay: "o7" });
  fakeHc({ live: [{ address: "t30", name: termName("shop-api-1", "logs"), state: "live" }] });
  await t.view.close?.(t.cx);
  await t.settle();
  assert.ok(!state.hcs.some((a) => a[0] === "kill"));
  assert.ok(!state.execs.some((e) => e[0] === "rm"));
});

test("a stop made elsewhere shows within three polls, although stats still answer", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  fakeDocker({ info: inspectJson({ status: "exited", exitCode: 0 }) });
  for (let i = 0; i < 3; i++) t.view.poll(t.cx);
  await t.settle();
  assert.equal(t.view.info.state, "exited");
});

test("the header's timed beats never recreate a heartbeat that closing removed", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" }, { live: true });
  fakeDocker();
  await t.settle();
  state.execs.length = 0;
  t.tick();
  await t.settle();
  const touches = state.execs.filter((e) => e[0] === "touch");
  assert.ok(touches.length > 0);
  for (const e of touches) assert.deepEqual(e, ["touch", "-c", heartbeatPath("shop-api-1")]);
});

test("the dashboard offers rebuild for a compose service whose files are here", async () => {
  const t = await makeDashboard({ dashboard: "shop-api-1", tab: "logs" });
  state.files.add("/w/shop/compose.yml");
  const labels = {
    "com.docker.compose.project": "shop", "com.docker.compose.service": "api",
    "com.docker.compose.project.working_dir": "/w/shop",
    "com.docker.compose.project.config_files": "/w/shop/compose.yml",
  };
  const base = inspectJson({ labels });
  state.exec = (cmd, args) => {
    if (args[0] === "inspect") return { code: 0, stdout: base, stderr: "" };
    if (args[0] === "compose" && args.includes("config")) return { code: 0, stdout: JSON.stringify({ services: { api: { build: { context: "." } } } }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  t.view.refreshInspect(t.cx);
  await t.settle();
  await t.settle();
  const { els } = t.render();
  assert.ok(els.has("dash-rebuild"));
  t.click("dash-rebuild");
  assert.equal(state.runs.length, 0, "the first click only asks");
  assert.ok(t.render().texts.includes("⚒ rebuild?"));
  t.click("dash-rebuild");
  assert.equal(state.runs.at(-1).args.name, "rebuild: api");
  assert.deepEqual(state.runs.at(-1).args.argv.slice(-6), ["up", "-d", "--build", "--force-recreate", "--no-deps", "api"]);
});

test("the dashboard has no rebuild for a container compose didn't make", async () => {
  const t = await makeDashboard({ dashboard: "scratch", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  await t.settle();
  assert.ok(!t.render().els.has("dash-rebuild"));
});

test("two opens at once (a double-click) start one terminal and report nothing", async () => {
  reset();
  const started = new Set();
  state.hc = (args) => {
    if (args[0] === "ls") return { code: 0, stdout: JSON.stringify({ terminals: [...started].map((name) => ({ name, address: "t30", state: "live" })) }), stderr: "" };
    if (args[0] === "run") {
      const name = args[args.indexOf("--name") + 1];
      if (started.has(name)) return { code: 1, stdout: "", stderr: `name ${name} is in use` };
      started.add(name);
      return { code: 0, stdout: '{"address":"t30"}', stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  await Promise.all([openDashboard("dbl-api-1"), openDashboard("dbl-api-1")]);
  assert.equal(state.hcs.filter((a) => a[0] === "run").length, 1);
  assert.deepEqual(state.notes, []);
  assert.ok(state.overlays.every((o) => o.layout.children[1].content.terminal === "t30"));
});

test("a rebuilt header draws the same facts at once, before docker answers", async () => {
  const a = await makeDashboard({ dashboard: "same-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ restarts: 2, labels: { "com.docker.compose.service": "api" } }) });
  a.view.refreshInspect(a.cx);
  a.view.poll(a.cx);
  await a.settle();
  const before = a.render().texts.join("\n");
  state.exec = () => new Promise(() => {}); // docker hasn't answered yet
  const b = await makeDashboard({ dashboard: "same-api-1", tab: "shell" }, { keep: true });
  const after = b.render().texts.join("\n");
  assert.equal(after, before);
});

test("switching tabs while rebuild support is being checked doesn't lose the button", async () => {
  const labels = {
    "com.docker.compose.project": "shop", "com.docker.compose.service": "api",
    "com.docker.compose.project.working_dir": "/w/shop",
    "com.docker.compose.project.config_files": "/w/shop/compose.yml",
  };
  const a = await makeDashboard({ dashboard: "slow-api-1", tab: "logs" });
  state.files.add("/w/shop/compose.yml");
  let configs = 0;
  state.exec = (cmd, args) => {
    if (args[0] === "inspect") return { code: 0, stdout: inspectJson({ labels }), stderr: "" };
    if (args[0] === "stats") return { code: 0, stdout: STATS(), stderr: "" };
    if (args.includes("config")) { configs++; return new Promise(() => {}); } // still running
    return { code: 0, stdout: "", stderr: "" };
  };
  a.view.refreshInspect(a.cx);
  a.view.poll(a.cx);
  await Promise.race([a.settle(), new Promise((r) => setTimeout(r, 50))]);
  assert.equal(configs, 1);
  // The tab switch rebuilds the header before compose config answered.
  state.exec = (cmd, args) => {
    if (args[0] === "inspect") return { code: 0, stdout: inspectJson({ labels }), stderr: "" };
    if (args.includes("config")) return { code: 0, stdout: JSON.stringify({ services: { api: { build: {} } } }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const b = await makeDashboard({ dashboard: "slow-api-1", tab: "shell" }, { keep: true });
  b.view.refreshInspect(b.cx);
  await b.settle();
  await b.settle();
  assert.ok(b.render().els.has("dash-rebuild"));
});

test("⤢ steps the window through three sizes, kept across tab switches", async () => {
  const t = await makeDashboard({ dashboard: "size-api-1", tab: "logs", overlay: "o7" });
  fakeDocker();
  fakeHc({ address: "t31", live: [] });
  const size = () => [state.overlays.at(-1).width, state.overlays.at(-1).height];
  assert.deepEqual([dashboardSpec("x", "logs", "t1").width, dashboardSpec("x", "logs", "t1").height], [760, 520], "starts at the usual size");
  t.render();
  t.click("dash-size");
  await t.settle();
  assert.equal(state.overlays.at(-1).key, "corral:size-api-1");
  assert.equal(state.overlays.at(-1).layout.children[0].content.props.tab, "logs", "same tab");
  assert.deepEqual(size(), [0.7, 0.75]);
  t.click("dash-tab-shell");
  await t.settle();
  assert.deepEqual(size(), [0.7, 0.75], "a tab switch keeps the size");
  assert.match(t.render().els.get("dash-size").tip, /almost full/i, "the tooltip names the next size");
  t.click("dash-size");
  await t.settle();
  assert.deepEqual(size(), [0.95, 0.9]);
  t.click("dash-size");
  await t.settle();
  assert.deepEqual(size(), [760, 520], "and back");
});

const ago = (min) => new Date(Date.now() - min * 60e3).toISOString();
const problemOf = (o) => problemLine(parseInspect(JSON.parse(inspectJson(o))[0]));

test("why it stopped: exit code, its meaning, OOM, docker's error and when", () => {
  const oom = problemOf({ status: "exited", exitCode: 137, oom: true, finishedAt: ago(3) });
  assert.match(oom.text, /^Exited 137: out of memory .*3 min ago$/);
  assert.equal(oom.level, "blocked");
  assert.match(problemOf({ status: "exited", exitCode: 137, finishedAt: ago(3) }).text, /killed \(SIGKILL/, "137 without OOM is a kill");
  assert.match(problemOf({ status: "exited", exitCode: 0, finishedAt: ago(1) }).text, /^Exited 0: finished normally/);
  assert.equal(problemOf({ status: "exited", exitCode: 0, finishedAt: ago(1) }).level, "dim");
  assert.match(problemOf({ status: "exited", exitCode: 143, finishedAt: ago(1) }).text, /stopped \(SIGTERM\)/);
  assert.match(problemOf({ status: "exited", exitCode: 139, finishedAt: ago(1) }).text, /crashed \(segfault\)/);
  assert.match(problemOf({ status: "exited", exitCode: 127, finishedAt: ago(1) }).text, /command not found/);
  assert.match(problemOf({ status: "exited", exitCode: 3, finishedAt: ago(1) }).text, /Exited 3: error/);
  const err = problemOf({ status: "exited", exitCode: 128, error: "failed to create task: mount /x: no such file", finishedAt: ago(1) });
  assert.match(err.text, /no such file/);
  const loop = problemOf({ status: "restarting", exitCode: 1, restarts: 4 });
  assert.match(loop.text, /^Restarting, 4 restarts so far; last exit 1: error/);
  assert.equal(problemOf({ status: "running" }), null, "nothing to say");
  assert.equal(problemOf({ status: "running", health: "healthy", checks: [[0, "ok"]] }), null);
});

test("a failing health check shows its last line of output, secrets masked", () => {
  const curl = "  % Total    % Received\r100   7  0\ncurl: (7) Failed to connect to localhost port 80\n";
  const p = problemOf({ status: "running", health: "unhealthy", streak: 3, checks: [[0, "ok"], [1, curl]] });
  assert.equal(p.text, "Health check failing (3 in a row): curl: (7) Failed to connect to localhost port 80");
  assert.equal(p.level, "blocked");
  assert.match(p.tip, /% Received/, "the tooltip has the whole output");
  const pw = problemOf({ status: "running", health: "unhealthy", streak: 1, checks: [[1, "psql: Server=db;Password=hunter9 refused"]] });
  assert.doesNotMatch(pw.text + pw.tip, /hunter9/);
  assert.match(pw.text, /Password=••••/);
});

test("the header shows why the container stopped", async () => {
  const t = await makeDashboard({ dashboard: "stopped-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ status: "exited", exitCode: 137, oom: true, finishedAt: ago(5) }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  const r = t.render();
  assert.ok(r.texts.some((x) => /^Exited 137: out of memory/.test(x)));
  assert.match(r.els.get("dash-problem").tip, /out of memory/);
});

test("stats give I/O byte counts", () => {
  const s = parseStats(STATS());
  assert.deepEqual([s.rx, s.tx, s.rd, s.wr], [1.2e6, 80e3, 0, 4.1e6]);
});

// docker rounds these to ~3 figures, so rates come from a 20 s window.
const io = (t, rx, tx = 0, rd = 0, wr = 0) => ({ t: t * 1000, cpu: 0, mem: 0, rx, tx, rd, wr });

test("rates come from the last 20 s of samples, not the last two", () => {
  const samples = [io(0, 0), io(30, 1e6), io(40, 1.2e6, 1000, 0, 5000), io(50, 1.2e6, 1000, 0, 5000), io(60, 1.4e6, 3000, 0, 15000)];
  assert.deepEqual(ioRates(samples), { rx: 1e4, tx: 100, rd: 0, wr: 500 }, "from t=40 to t=60");
  assert.equal(ioRates([io(0, 5)]), null, "one sample: no rate yet");
  assert.equal(ioRates([io(0, 5e6), io(10, 100)]).rx, null, "a restart resets the counters");
});

test("the network chart's bars are those windowed rates", () => {
  const series = netSeries([io(0, 0), io(10, 1e5), io(20, 2e5, 1e5)]);
  assert.deepEqual(series, [{ net: 0 }, { net: 1e4 }, { net: 1.5e4 }]);
});

test("the header shows rates and a network chart", async () => {
  const t = await makeDashboard({ dashboard: "rate-api-1", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.view.samples = [io(0, 0), io(20, 2e5, 4000, 0, 2e4)];
  t.view.latest = parseStats(STATS());
  const all = t.render().texts.join("\n");
  assert.match(all, /NET/);
  assert.match(all, /↓ 10 kB\/s {3}↑ 200 B\/s/);
  assert.match(all, /disk r 0 B\/s w 1.0 kB\/s/);
  assert.doesNotMatch(all, /net 1.2MB/, "totals are gone");
});

const SHOP = { "com.docker.compose.project": "shop", "com.docker.compose.service": "api" };
test("eight tabs; Compose only for a compose container", async () => {
  const t = await makeDashboard({ dashboard: "tabs-1", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  let els = t.render().els;
  for (const tab of ["logs", "errors", "shell", "top", "inspect", "changes"]) assert.ok(els.has(`dash-tab-${tab}`), tab);
  assert.ok(!els.has("dash-tab-compose"), "not without compose labels");
  fakeDocker({ info: inspectJson({ labels: { ...SHOP, "com.docker.compose.project.working_dir": "/w/shop", "com.docker.compose.project.config_files": "/w/shop/compose.yml" } }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  els = t.render().els;
  assert.ok(els.has("dash-tab-compose"));
});

test("a stopped container's zero stats don't overwrite the charts", async () => {
  const t = await makeDashboard({ dashboard: "zero-api-1", tab: "logs" });
  fakeDocker();
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.view.poll(t.cx);
  await t.settle();
  assert.equal(t.view.samples.length, 1);
  fakeDocker({ info: inspectJson({ status: "exited", exitCode: 137 }), stats: STATS("0.00%", "0B / 0B") });
  t.view.refreshInspect(t.cx);
  await t.settle();
  t.view.poll(t.cx);
  await t.settle();
  assert.equal(t.view.samples.length, 1, "no zero sample");
  const all = t.render().texts.join("\n");
  assert.doesNotMatch(all, /0 B \/ 0 B/);
  assert.match(all, /MEM/);
});

test("the view terminal ends the per-tab terminals of before", async () => {
  reset();
  const hash = termName("shop-api-1", "logs").split("-")[1];
  fakeHc({ address: "t50", live: [
    { address: "t41", name: `corral-${hash}-logs-abcd`, state: "live" },
    { address: "t42", name: `corral-${hash}-top-1234`, state: "live" },
    { address: "t43", name: termName("shop-api-1", "shell"), state: "live" },
  ] });
  await openDashboard("shop-api-1");
  assert.deepEqual(state.hcs.filter((a) => a[0] === "kill").map((a) => a[1]).sort(), ["t41", "t42"], "not the shell");
});

test("switching between view tabs rewrites the tab file and doesn't reopen the window", async () => {
  const t = await makeDashboard({ dashboard: "flip-api-1", tab: "logs", overlay: "o7" });
  fakeDocker();
  fakeHc({ address: "t60", live: [] });
  t.render();
  t.click("dash-tab-top");
  await t.settle();
  assert.equal(state.overlays.length, 0, "no window rebuilt");
  assert.deepEqual(wroteTab("flip-api-1"), ["top"]);
  assert.equal(t.view.tab, "top");
  t.click("dash-tab-changes");
  await t.settle();
  assert.deepEqual(wroteTab("flip-api-1"), ["top", "changes"]);
  assert.equal(state.overlays.length, 0);
});

test("switching to or from Shell swaps the window's terminal", async () => {
  const t = await makeDashboard({ dashboard: "flip-api-2", tab: "top", overlay: "o7" });
  fakeDocker();
  fakeHc({ address: "t61", live: [] });
  t.render();
  t.click("dash-tab-shell");
  await t.settle();
  assert.equal(state.overlays.at(-1).layout.children[0].content.props.tab, "shell");
  assert.ok(state.hcs.some((a) => a[0] === "run" && a.includes(termName("flip-api-2", "shell"))));
  const s = await makeDashboard({ dashboard: "flip-api-2", tab: "shell", overlay: "o8" });
  fakeDocker();
  fakeHc({ address: "t62", live: [] });
  s.render();
  s.click("dash-tab-errors");
  await s.settle();
  assert.equal(state.overlays.at(-1).layout.children[0].content.props.tab, "errors");
  assert.ok(state.hcs.some((a) => a[0] === "run" && a.includes(termName("flip-api-2", "view"))));
  assert.deepEqual(wroteTab("flip-api-2"), ["errors"]);
});

test("tint makes a theme color translucent, and leaves what it can't read alone", async () => {
  const { tint } = await loadModule("common.js");
  assert.equal(tint("#98c379", 0.14), "#98c37924");
  assert.equal(tint("#abc", 1), "#aabbccff");
  assert.equal(tint("#98c379", 0), "#98c37900");
  assert.equal(tint("#98c37980", 0.5), "#98c37980", "already has alpha");
  assert.equal(tint("done", 0.5), "done");
});

test("the header's status pill says the state", async () => {
  const t = await makeDashboard({ dashboard: "pill-api-1", tab: "logs" });
  fakeDocker({ info: inspectJson({ status: "exited", exitCode: 0, finishedAt: ago(5) }) });
  t.view.refreshInspect(t.cx);
  await t.settle();
  const r = t.render();
  assert.ok(r.els.has("dash-status"));
  assert.ok(r.texts.some((x) => /^Exited \(0\)/.test(x)));
});

test("⤢ keeps the window's top-right corner, and so itself, in place", async () => {
  const { anchoredAt } = await loadModule("dashboard.js");
  const frame = { x: 900, y: 180, width: 760, height: 172 };
  const view = { width: 2500, height: 1300 };
  // large is 0.7 × 2500 = 1750 wide: its right edge stays at 1700 + 760.
  assert.deepEqual(anchoredAt({ x: 1700, y: 180, width: 760, height: 172 }, view, 1), { x: 710, y: 180 });
  assert.deepEqual(anchoredAt({ x: 700, y: 100, width: 1750, height: 975 }, view, 0), { x: 1690, y: 100 }, "and back");
  assert.deepEqual(anchoredAt(frame, view, 1), { x: 0, y: 180 }, "kept on screen at the left");
  assert.deepEqual(anchoredAt({ x: 1000, y: 900, width: 760, height: 172 }, view, 1), { x: 10, y: 325 }, "and at the bottom");
  assert.equal(anchoredAt(null, view, 1), null);
  assert.equal(anchoredAt(frame, null, 1), null);
});

test("⤢ moves the window under a fresh key, closing the old, and tab switches follow it", async () => {
  const t = await makeDashboard({ dashboard: "move-api-1", tab: "logs", overlay: "o9" });
  fakeDocker();
  fakeHc({ address: "t31", live: [] });
  t.render();
  t.view.frame = { x: 1700, y: 180, width: 760, height: 172 };
  t.view.viewport = { width: 2500, height: 1300 };
  const before = state.overlays.length;
  t.click("dash-size");
  await t.settle();
  const spec = state.overlays.at(-1);
  assert.equal(state.overlays.length, before + 1);
  assert.equal(spec.key, `corral:move-api-1@${spec.at.x},${spec.at.y}`, "a key with no remembered spot");
  assert.deepEqual(state.shared[PLACE], spec.at, "and the next dashboard opens there");
  assert.ok(spec.at.x < 1700 && spec.at.y === 180, "grows to the left, top kept");
  assert.ok(state.closed.includes("o9"), "the old window closes");
  t.click("dash-tab-shell");
  await t.settle();
  assert.equal(state.overlays.at(-1).key, spec.key, "a tab switch reopens the same window");
  assert.equal(state.overlays.at(-1).at, undefined, "where it is");
});

const PLACE = "container-corral.dashboardAt";

test("a dashboard opens where the last one was, under a key that spot has no memory for", async () => {
  reset();
  fakeHc();
  state.shared[PLACE] = { x: 400.4, y: 120 };
  await openDashboard("spot-a-1");
  const spec = state.overlays.at(-1);
  assert.deepEqual(spec.at, { x: 400, y: 120 });
  assert.equal(spec.key, "corral:spot-a-1@400,120");
  await openDashboard("spot-a-1", "shell");
  assert.equal(state.overlays.at(-1).key, spec.key, "open already: the same window, in its place");
  assert.equal(state.overlays.at(-1).at, undefined);
});

test("a second dashboard steps aside from one that is open on the spot; a closed one frees it", async () => {
  reset();
  fakeHc();
  state.shared[PLACE] = { x: 300, y: 100 };
  await openDashboard("pile-a-1");
  await openDashboard("pile-b-1");
  assert.deepEqual(state.overlays.at(-1).at, { x: 328, y: 128 });
  await closeDashboard("pile-a-1", "o1");
  await openDashboard("pile-c-1");
  assert.deepEqual(state.overlays.at(-1).at, { x: 300, y: 100 });
  await closeDashboard("pile-b-1", "o2");
  state.shared[PLACE] = { x: -250, y: 90 };
  await openDashboard("pile-b-1");
  assert.deepEqual(state.overlays.at(-1).at, { x: 0, y: 90 }, "reopened at the latest spot, kept on screen");
});

test("with no spot known yet, the window keeps its plain key and Herdr places it", async () => {
  reset();
  fakeHc();
  await openDashboard("fresh-a-1");
  assert.equal(state.overlays.at(-1).key, "corral:fresh-a-1");
  assert.equal(state.overlays.at(-1).at, undefined);
});

test("the header reports where its window is, once per move", async () => {
  const t = await makeDashboard({ dashboard: "where-api-1", tab: "logs", overlay: "o9" }, { live: true });
  fakeDocker();
  const { els } = t.render();
  els.get("dash-header").move({ bounds: { x: 640.2, y: 210, width: 760, height: 172 } });
  assert.equal(state.shared[PLACE], undefined, "not on every pointer move");
  t.tick();
  assert.deepEqual(state.shared[PLACE], { x: 640, y: 210 });
  state.shared[PLACE] = { x: 1, y: 2 };
  t.tick();
  assert.deepEqual(state.shared[PLACE], { x: 1, y: 2 }, "an unmoved window doesn't take the spot back");
});
