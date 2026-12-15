import { test } from "node:test";
import assert from "node:assert/strict";
import { makeView, psLine, event, load, state } from "./helpers.mjs";

const COMPOSE = (project, service, extra = "") =>
  `com.docker.compose.project=${project},com.docker.compose.service=${service},` +
  `com.docker.compose.project.working_dir=/w/${project},` +
  `com.docker.compose.project.config_files=/w/${project}/a.yml,/w/${project}/b.yml,` +
  `com.docker.compose.project.environment_file=/w/${project}/.env${extra}`;

const titles = () => state.notes.map((n) => n.title);

// ── docker ps parsing ─────────────────────────────────────────────────────────

test("parses labels whose values contain commas", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a", labels: COMPOSE("shop", "api", ",com.docker.compose.depends_on=db:x:false,cache:x:false") })]);
  const [c] = t.view.containers;
  assert.equal(c.project, "shop");
  assert.equal(c.service, "api");
  assert.deepEqual(c.compose.files, ["/w/shop/a.yml", "/w/shop/b.yml"]);
  assert.deepEqual(c.compose.envFiles, ["/w/shop/.env"]);
});

test("parses ports: ranges, bound address, udp, IPv6 duplicates, unpublished", async () => {
  const t = makeView();
  await load(t, [psLine({
    id: "a",
    ports: "0.0.0.0:8080->80/tcp, [::]:8080->80/tcp, 127.0.0.1:9000-9001->9000-9001/tcp, 0.0.0.0:53->53/udp, 3000/tcp, 0.0.0.0:8443->443/tcp",
  })]);
  const ports = t.view.containers[0].ports;
  assert.deepEqual(ports.map((p) => p.label), ["8080→80", "9000-9001→9000-9001", "53→53/udp", "8443→443"]);
  assert.equal(ports[1].ip, "127.0.0.1");
  assert.equal(ports[3].tls, true);
});

test("reads exit code and health from the status", async () => {
  const t = makeView();
  await load(t, [
    psLine({ id: "a", state: "exited", status: "Exited (137) 3 seconds ago" }),
    psLine({ id: "b", status: "Up 2 minutes (unhealthy)" }),
    psLine({ id: "c", status: "Up 2 minutes (health: starting)" }),
  ]);
  const [a, b, c] = t.view.containers;
  assert.equal(a.code, "137");
  assert.equal(b.health, "unhealthy");
  assert.equal(c.health, "starting");
});

// ── port links ───────────────────────────────────────────────────────────────

test("port links use localhost locally and the remote host on a remote context", () => {
  const t = makeView();
  const any = { ip: "0.0.0.0", host: "8080", tls: false };
  const loop = { ip: "127.0.0.1", host: "5432", tls: false };
  const tls = { ip: "", host: "8443", tls: true };
  assert.equal(t.view.portUrl(any), "http://localhost:8080");
  assert.equal(t.view.portUrl(loop), "http://localhost:5432");
  assert.equal(t.view.portUrl(tls), "https://localhost:8443");
  t.view.host = "box";
  assert.equal(t.view.portUrl(any), "http://box:8080");
  assert.equal(t.view.portUrl(loop), null);
});

// ── exit notifications from docker events ────────────────────────────────────

test("a fast crash loop sends one 'keeps crashing' notification", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents([0, 1000, 2000, 3000].map((d) => event("die", "loop", { at: at + d, code: "1" })).join("\n"), t.cx);
  t.fire();
  assert.deepEqual(titles(), ["loop keeps crashing"]);
});

test("a slow crash loop is caught on its second exit, then muted", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents(event("die", "slow", { at, code: "1" }), t.cx);
  t.fire();
  t.view.handleEvents(event("die", "slow", { at: at + 30000, code: "1" }), t.cx);
  t.fire();
  t.view.handleEvents(event("die", "slow", { at: at + 60000, code: "1" }), t.cx);
  t.fire();
  assert.deepEqual(titles(), ["slow exited (1)", "slow keeps crashing"]);
});

test("requested stops are not reported, whichever event comes first", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents([event("stop", "a", { at }), event("die", "a", { at: at + 500, code: "137" })].join("\n"), t.cx);
  t.view.handleEvents([event("die", "b", { at, code: "137" }), event("stop", "b", { at: at + 100 })].join("\n"), t.cx);
  t.view.expectExit([{ id: "c-id" }]);
  t.view.handleEvents(event("die", "c", { at, code: "143" }), t.cx);
  t.fire();
  assert.deepEqual(state.notes, []);
});

test("a stop after an earlier crash isn't a crash loop, though its die comes first", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents(event("die", "api", { at: at - 300000, code: "1" }), t.cx);
  t.fire();
  t.view.handleEvents([event("die", "api", { at, code: "137" }), event("stop", "api", { at: at + 100 })].join("\n"), t.cx);
  t.fire();
  assert.deepEqual(titles(), ["api exited (1)"]);
  assert.ok(!t.view.muted["api-id"], "and it isn't muted");
});

test("a stop that arrives a window after its die lifts the crash-loop mute", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents(event("die", "api", { at: at - 300000, code: "1" }), t.cx);
  t.view.handleEvents(event("die", "api", { at, code: "137" }), t.cx);
  assert.ok(t.view.muted["api-id"]);
  t.view.handleEvents(event("stop", "api", { at: at + 100 }), t.cx);
  assert.ok(!t.view.muted["api-id"]);
});

test("repeated event windows don't notify twice", () => {
  const t = makeView();
  const lines = event("die", "a", { code: "2" });
  t.view.handleEvents(lines, t.cx);
  t.view.handleEvents(lines, t.cx);
  t.fire();
  assert.deepEqual(titles(), ["a exited (2)"]);
});

test("exits are batched and grouped by project", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents([
    event("die", "api", { at, code: "1", labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "api" } }),
    event("die", "web", { at, code: "0" }),
  ].join("\n"), t.cx);
  t.fire();
  assert.equal(state.notes.length, 1);
  assert.equal(state.notes[0].title, "2 containers exited (1 with errors)");
  assert.equal(state.notes[0].body, "shop: api\nstandalone: web");
  assert.equal(state.notes[0].level, "warning");
});

test("a removed (--rm) container's notification has no logs action", () => {
  const t = makeView();
  t.view.handleEvents(event("die", "gone", { code: "3" }), t.cx);
  t.fire();
  assert.equal(state.notes[0].action, undefined);
});

test("an out-of-memory kill says so", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents([event("oom", "big", { at }), event("die", "big", { at: at + 10, code: "137" })].join("\n"), t.cx);
  t.fire();
  assert.deepEqual(titles(), ["big exited (137, out of memory)"]);
});

test("unhealthy notifies once per change", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents([
    event("health_status: unhealthy", "h", { at }),
    event("health_status: unhealthy", "h", { at: at + 2000 }),
    event("health_status: healthy", "h", { at: at + 4000 }),
    event("health_status: unhealthy", "h", { at: at + 6000 }),
  ].join("\n"), t.cx);
  assert.deepEqual(titles(), ["h is unhealthy", "h is unhealthy"]);
});

test("unhealthy again after a restart notifies again", () => {
  const t = makeView();
  const at = Date.now();
  t.view.handleEvents([
    event("health_status: unhealthy", "db", { at }),
    event("start", "db", { at: at + 2000 }),
    event("health_status: unhealthy", "db", { at: at + 9000 }),
  ].join("\n"), t.cx);
  assert.deepEqual(titles(), ["db is unhealthy", "db is unhealthy"]);
});

test("exits during a docker outage are reported when it answers again", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "x" }), psLine({ id: "y" })]);
  state.exec = () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" });
  t.view.refresh(t.cx);
  await t.settle();
  assert.ok(t.view.stale);
  t.view.diffNext = true; // the outage outlasted the event history
  await load(t, [psLine({ id: "x", state: "exited", status: "Exited (2) 1 minute ago" }), psLine({ id: "y" })]);
  t.fire();
  assert.deepEqual(titles(), ["x exited (2)"]);
});

test("events are asked for, and read, by the daemon's clock", async () => {
  const t = makeView();
  const ahead = 20; // the remote daemon's clock is 20 s ahead of ours
  state.exec = (cmd, args) => (args[0] === "info"
    ? { code: 0, stdout: `${new Date(Date.now() + ahead * 1000).toISOString().replace("Z", "123456Z")}\n`, stderr: "" }
    : { code: 0, stdout: "", stderr: "" });
  t.view.refreshContext(t.cx);
  await t.settle();
  assert.ok(Math.abs(t.view.clockSkew - ahead) < 1, `skew ${t.view.clockSkew}`);
  const now = Date.now() / 1000;
  t.view.eventsFloor = now - 10;
  t.view.eventsUntil = now - 10;
  t.view.refreshEvents(t.cx);
  await t.settle();
  const args = state.execs.find((e) => e[1] === "events");
  const until = Number(args[args.indexOf("--until") + 1]);
  const since = Number(args[args.indexOf("--since") + 1]);
  assert.ok(Math.abs(until - (now - 2 + ahead)) < 1, "--until in the daemon's time");
  assert.ok(Math.abs(since - (now - 10 + ahead)) < 1, "--since too");
  // A stop (daemon time) is matched to our own clock's sense of now.
  t.view.handleEvents(event("stop", "a", { at: Date.now() + ahead * 1000 }), t.cx);
  assert.ok(Math.abs(t.view.stopped["a-id"] - Date.now()) < 1000);
});

test("a local daemon's clock is ours: no skew from the time the call took", async () => {
  const t = makeView();
  state.exec = (cmd, args) => ({ code: 0, stdout: args[0] === "info" ? new Date(Date.now() + 300).toISOString() : "", stderr: "" });
  t.view.refreshContext(t.cx);
  await t.settle();
  assert.equal(t.view.clockSkew, 0);
});

test("after a gap, exits are found by comparing lists (143 skipped)", () => {
  const t = makeView();
  t.view.containers = [
    { id: "x", name: "x", state: "running", project: "\u0000standalone" },
    { id: "y", name: "y", state: "running", project: "\u0000standalone" },
  ];
  t.view.diffExits([
    { id: "x", name: "x", image: "i", state: "exited", code: "2", project: "\u0000standalone" },
    { id: "y", name: "y", image: "i", state: "exited", code: "143", project: "\u0000standalone" },
  ], t.cx);
  t.fire();
  assert.deepEqual(titles(), ["x exited (2)"]);
});

// ── problems view ────────────────────────────────────────────────────────────

test("problems: unhealthy, restarting, failed; 137 only when out of memory", async () => {
  const t = makeView();
  await load(t, [
    psLine({ id: "ok", status: "Up 1 minute (healthy)" }),
    psLine({ id: "sick", status: "Up 1 minute (unhealthy)" }),
    psLine({ id: "loop", state: "restarting", status: "Restarting (1) 2 seconds ago" }),
    psLine({ id: "fail", state: "exited", status: "Exited (2) 1 minute ago" }),
    psLine({ id: "stopped", state: "exited", status: "Exited (143) 1 minute ago" }),
    psLine({ id: "killed", state: "exited", status: "Exited (137) 1 minute ago" }),
    psLine({ id: "oom", state: "exited", status: "Exited (137) 1 minute ago" }),
  ]);
  t.view.oom.oom = true;
  t.view.setMode("problems", t.cx);
  assert.deepEqual(t.view.entries().filter((e) => e.row).map((e) => e.row.id).sort(), ["fail", "loop", "oom", "sick"]);
  const { texts } = t.render();
  assert.ok(texts.includes("⚠ 4"));
});

// ── compose actions ──────────────────────────────────────────────────────────

test("compose up runs in a tab with the project's files, and expects its exits", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a", labels: COMPOSE("shop", "api") })]);
  t.view.composeTab("shop", t.view.containers[0].compose, "up");
  const { name, args } = state.runs.at(-1);
  assert.equal(name, "tab.new");
  assert.equal(args.folder, "/w/shop");
  assert.deepEqual(args.argv.slice(4), [
    "docker", "compose", "-p", "shop", "--project-directory", "/w/shop",
    "-f", "/w/shop/a.yml", "-f", "/w/shop/b.yml", "--env-file", "/w/shop/.env", "up", "-d",
  ]);
  assert.ok(t.view.expectedExit.a);
});

test("the ⋯ row offers up/pull/down only when the compose files are here", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a", labels: COMPOSE("shop", "api") })]);
  t.view.moreOpen = "shop";
  assert.ok(t.render().texts.includes("Compose files aren't on this machine"));

  const u = makeView();
  state.files.add("/w/shop/a.yml");
  state.files.add("/w/shop/b.yml");
  await load(u, [psLine({ id: "a", labels: COMPOSE("shop", "api") })]);
  u.view.moreOpen = "shop";
  const { els } = u.render();
  for (const id of ["gup-shop", "gpull-shop", "gdown-shop", "gdir-shop"]) assert.ok(els.has(id), id);
  u.click("gdown-shop");
  assert.equal(state.runs.length, 0, "down asks first");
  u.render();
  u.click("gdown-shop");
  assert.match(state.runs.at(-1).args.name, /compose down: shop/);
});

// ── prune and disk use ───────────────────────────────────────────────────────

test("prune asks first, then reports what it reclaimed", async () => {
  const t = makeView();
  state.exec = (cmd, args) => (args[0] === "system" && args[1] === "df"
    ? { code: 0, stdout: '{"Type":"Images","Size":"9.884GB","Reclaimable":"1GB","TotalCount":"3"}\n{"Type":"Build Cache","Size":"61.58GB","Reclaimable":"52GB","TotalCount":"9"}', stderr: "" }
    : args[0] === "system" && args[1] === "prune"
      ? { code: 0, stdout: "Deleted build cache objects:\nabc\n\nTotal reclaimed space: 1.21GB\n", stderr: "" }
      : { code: 0, stdout: "", stderr: "" });
  t.view.loaded = true;
  t.view.refreshDf(t.cx);
  await t.settle();
  const { texts } = t.render();
  assert.ok(texts.includes("Images 9.9GB · Cache 62GB"), texts.join(" | "));

  t.click("prune");
  assert.ok(!state.execs.some((c) => c[2] === "prune"), "first click only arms");
  t.render();
  t.click("prune");
  await t.settle();
  assert.deepEqual(state.execs.find((c) => c[2] === "prune"), ["docker", "system", "prune", "-f"]);
  assert.deepEqual(state.notes.at(-1), { title: "Pruned", body: "Reclaimed 1.21GB", level: "success" });
});

// ── keys and copy ────────────────────────────────────────────────────────────

test("keys move the selection, open the dashboard or logs, and copy", async () => {
  const t = makeView({ focused: true });
  await load(t, [psLine({ id: "a", labels: COMPOSE("shop", "api") }), psLine({ id: "b", labels: COMPOSE("shop", "web") })]);
  t.key("j");
  assert.equal(t.view.selected, "a");
  t.key("down");
  assert.equal(t.view.selected, "b");
  t.key("down");
  assert.equal(t.view.selected, "b", "stays on the last row");
  t.key("k");
  t.key("y");
  assert.equal(t.cx.clipboard, "a");
  t.key("y", { modifiers: { shift: true, control: false, alt: false, platform: false } });
  assert.equal(t.cx.clipboard, "a", "the full ID (here the same as the name)");
  state.hc = (args) => (args[0] === "run" ? { code: 0, stdout: '{"address":"t30"}', stderr: "" } : { code: 0, stdout: '{"terminals":[]}', stderr: "" });
  t.key("enter");
  await t.settle();
  assert.equal(state.overlays.at(-1).key, "corral:a", "enter opens the dashboard");
  t.key("l");
  assert.deepEqual(state.runs.at(-1).args.argv, ["docker", "logs", "-f", "--tail", "300", "a"], "l follows logs in a tab");
  t.key("/", { key_char: "/" });
  assert.ok(t.view.filter.focused);
});

test("in the filter, esc clears it first, then leaves it", () => {
  const t = makeView({ focused: true });
  t.view.filter.emit("focus", t.cx);
  t.view.filter.set_value("api");
  t.view.query = "api";
  t.key("escape");
  assert.equal(t.view.query, "");
  assert.equal(t.view.filter.value(), "");
  t.key("escape");
  assert.ok(t.view.focus.is_focused());
});

test("ctrl and cmd chords are left to Herdr", async () => {
  const t = makeView({ focused: true });
  await load(t, [psLine({ id: "a" })]);
  t.key("j", { modifiers: { shift: false, control: true, alt: false, platform: false } });
  assert.equal(t.view.selected, null);
});

test("the copy button copies the name, or the ID with shift", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "abc123", name: "web" })]);
  t.view.hovered = "abc123";
  t.view.rowMore = "abc123";
  t.render();
  t.click("copy-abc123");
  assert.equal(t.cx.clipboard, "web");
  t.render();
  t.click("copy-abc123", { shift: true });
  assert.equal(t.cx.clipboard, "abc123");
});

// ── rendering ────────────────────────────────────────────────────────────────

test("renders every mode, a docker error and the empty states without throwing", async () => {
  const t = makeView({ focused: true });
  await load(t, [
    psLine({ id: "a", labels: COMPOSE("shop", "api"), ports: "0.0.0.0:8080->80/tcp" }),
    psLine({ id: "b", state: "exited", status: "Exited (139) 1 minute ago" }),
    psLine({ id: "c", state: "paused", status: "Up 1 minute (Paused)" }),
  ]);
  t.view.selected = "a";
  t.view.hovered = "b";
  t.view.hoveredGroup = "shop";
  for (const mode of ["all", "running", "problems"]) {
    t.view.setMode(mode, t.cx);
    t.render();
  }
  t.view.setMode("all", t.cx);
  assert.ok(t.render().texts.includes("Exited (139) 1 min ago · segfault"));

  t.view.error = "Cannot connect to the Docker daemon";
  assert.ok(t.render().texts.includes("Docker isn't reachable"));
  t.view.error = "permission denied while trying to connect";
  assert.ok(t.render().texts.includes("No permission to talk to Docker"));

  const e = makeView();
  await load(e, []);
  assert.ok(e.render().texts.includes("No containers"));
});

// ── hidden panel ─────────────────────────────────────────────────────────────

test("a panel that isn't drawn stops polling, and resumes when drawn", () => {
  const t = makeView();
  t.render();
  assert.equal(t.view.active(t.cx), true);
  t.view.renderedAt = Date.now() - 20000; // Herdr hasn't drawn it for 20 s
  assert.equal(t.view.active(t.cx), false);
  assert.equal(t.view.hidden, false, "first it asks for a render");
  assert.equal(t.view.active(t.cx), false);
  assert.equal(t.view.hidden, true, "none came: hidden");
  t.render(); // shown again
  assert.equal(t.view.active(t.cx), true);
  assert.equal(t.view.hidden, false);
});

test("showing a hidden panel skips what happened meanwhile", () => {
  const t = makeView();
  t.view.renderedAt = Date.now() - 20000;
  t.view.active(t.cx);
  t.view.active(t.cx);
  t.view.eventsUntil = Date.now() / 1000 - 600; // ten minutes hidden
  t.view.diffNext = true;
  t.render();
  t.view.active(t.cx);
  assert.equal(t.view.diffNext, false);
  assert.ok(Date.now() / 1000 - t.view.eventsFloor < 1, "events read from now on");
});

test("a shown panel that rendered late (docker was slow) isn't taken for hidden", () => {
  const t = makeView();
  t.render();
  t.view.pendingExits = [{ id: "x" }];
  t.view.diffNext = true;
  t.view.renderedAt = Date.now() - 13000; // the poll that would have drawn it hung
  assert.equal(t.view.active(t.cx), false);
  t.render(); // the render that tick asked for
  assert.equal(t.view.active(t.cx), true);
  assert.equal(t.view.hidden, false);
  assert.equal(t.view.pendingExits.length, 1, "pending exits are kept");
  assert.equal(t.view.diffNext, true, "nothing was reset");
});

test("clicking a container opens its dashboard, not a logs tab", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a1b2", name: "shop-api-1" })]);
  state.hc = (args) => (args[0] === "run" ? { code: 0, stdout: '{"address":"t30"}', stderr: "" } : { code: 0, stdout: '{"terminals":[]}', stderr: "" });
  t.render();
  t.click("row-a1b2");
  await t.settle();
  assert.equal(state.overlays.at(-1).key, "corral:shop-api-1");
  assert.ok(!state.runs.some((r) => r.name === "tab.new"));  state.els.get("row-a1b2").hover(true, t.cx);
  t.view.rowMore = "a1b2"; // its ⋯ line
  assert.match(t.render().els.get("logs-a1b2").tip, /\(l\)$/, "the logs button names its key");
});

test("given dashboard props, the mod is a dashboard header and polls no containers", async () => {
  const t = makeView({ props: { dashboard: "shop-api-1", tab: "logs" } });
  const { texts, els } = t.render();
  assert.ok(els.has("dash-tab-logs"));
  assert.ok(texts.includes("shop-api-1"));
  assert.ok(!state.execs.some((e) => e[1] === "ps"));
});

// ── rebuild ──────────────────────────────────────────────────────────────────

// `docker ps` lists `lines`; `compose … config` says which services build.
async function loadCompose(t, lines, builds = { api: true, web: false }) {
  const ps = lines.join("\n");
  const services = Object.fromEntries(Object.entries(builds).map(([s, b]) => [s, b ? { build: { context: "." }, image: `shop-${s}` } : { image: "nginx" }]));
  state.exec = (cmd, args) => {
    if (args[0] === "ps") return { code: 0, stdout: ps, stderr: "" };
    if (args[0] === "compose" && args.includes("config")) return { code: 0, stdout: JSON.stringify({ services }), stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  t.view.refresh(t.cx);
  await t.settle();
  await t.settle();
}

function hereFiles() {
  state.files.add("/w/shop/a.yml");
  state.files.add("/w/shop/b.yml");
}

test("a row offers rebuild for a service compose builds, and runs it in a tab", async () => {
  const t = makeView();
  hereFiles();
  await loadCompose(t, [psLine({ id: "a", name: "shop-api-1", labels: COMPOSE("shop", "api") })]);
  t.render();
  state.els.get("row-a").hover(true, t.cx);
  t.view.rowMore = "a"; // its ⋯ line
  const { els } = t.render();
  assert.match(els.get("rebuild-a").tip, /^Rebuild/);
  t.click("rebuild-a");
  assert.equal(state.runs.length, 0, "the first click only asks");
  assert.ok(t.render().texts.includes("rebuild?"));
  t.click("rebuild-a");
  const { name, args } = state.runs.at(-1);
  assert.equal(name, "tab.new");
  assert.equal(args.name, "rebuild: api");
  assert.deepEqual(args.argv.slice(4), [
    "docker", "compose", "-p", "shop", "--project-directory", "/w/shop",
    "-f", "/w/shop/a.yml", "-f", "/w/shop/b.yml", "--env-file", "/w/shop/.env",
    "up", "-d", "--build", "--force-recreate", "--no-deps", "api",
  ]);
  assert.ok(t.view.expectedExit.a, "its exit isn't reported");
});

test("a row offers pull & recreate for a service that uses an image", async () => {
  const t = makeView();
  hereFiles();
  await loadCompose(t, [psLine({ id: "w", name: "shop-web-1", labels: COMPOSE("shop", "web") })]);
  t.render();
  state.els.get("row-w").hover(true, t.cx);
  t.view.rowMore = "w"; // its ⋯ line
  const { els } = t.render();
  assert.match(els.get("rebuild-w").tip, /^Pull & recreate/);
  t.click("rebuild-w");
  t.render();
  t.click("rebuild-w");
  assert.equal(state.runs.at(-1).args.name, "pull & recreate: web");
  assert.deepEqual(state.runs.at(-1).args.argv.slice(-7), ["up", "-d", "--pull", "always", "--force-recreate", "--no-deps", "web"]);
});

test("no rebuild without the compose files here, or for a standalone container", async () => {
  const t = makeView();
  await loadCompose(t, [psLine({ id: "a", labels: COMPOSE("shop", "api") }), psLine({ id: "s", name: "scratch" })]);
  for (const id of ["a", "s"]) {
    t.render();
    state.els.get(`row-${id}`).hover(true, t.cx);
    t.view.rowMore = id; // its ⋯ line
    assert.ok(!t.render().els.has(`rebuild-${id}`), id);
  }
});

test("a service behind a compose profile still gets rebuild, not pull & recreate", async () => {
  const t = makeView();
  hereFiles();
  const ps = psLine({ id: "k", name: "shop-worker-1", labels: COMPOSE("shop", "worker") });
  state.exec = (cmd, args) => {
    if (args[0] === "ps") return { code: 0, stdout: ps, stderr: "" };
    if (args[0] === "compose" && args.includes("config")) {
      // Without --profile '*', compose leaves profile-only services out.
      const services = args.includes("--profile") ? { worker: { build: { context: "." } } } : {};
      return { code: 0, stdout: JSON.stringify({ services }), stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  t.view.refresh(t.cx);
  await t.settle();
  await t.settle();
  t.render();
  state.els.get("row-k").hover(true, t.cx);
  t.view.rowMore = "k"; // its ⋯ line
  assert.match(t.render().els.get("rebuild-k").tip, /^Rebuild/);
});

test("no rebuild for a service compose config doesn't list", async () => {
  const t = makeView();
  hereFiles();
  await loadCompose(t, [psLine({ id: "g", name: "shop-ghost-1", labels: COMPOSE("shop", "ghost") })]);
  t.render();
  state.els.get("row-g").hover(true, t.cx);
  t.view.rowMore = "g"; // its ⋯ line
  assert.ok(!t.render().els.has("rebuild-g"));
});

test("containers of one project started with different compose files each get rebuild and the ⋯ row", async () => {
  const t = makeView();
  hereFiles();
  const one = "com.docker.compose.project=shop,com.docker.compose.service=web,com.docker.compose.project.working_dir=/w/shop,com.docker.compose.project.config_files=/w/shop/a.yml";
  // docker ps lists web (a.yml only) first; api (a.yml and b.yml) sorts first in the group.
  await loadCompose(t, [psLine({ id: "w", name: "shop-web-1", labels: one }), psLine({ id: "a", name: "shop-api-1", labels: COMPOSE("shop", "api") })]);
  for (const id of ["w", "a"]) {
    t.render();
    state.els.get(`row-${id}`).hover(true, t.cx);
    t.view.rowMore = id; // its ⋯ line
    assert.ok(t.render().els.has(`rebuild-${id}`), id);
    state.els.get(`row-${id}`).hover(false, t.cx);
  }
  t.view.moreOpen = "shop";
  const { texts, els } = t.render();
  assert.ok(els.has("gup-shop"));
  assert.ok(!texts.includes("Compose files aren't on this machine"));
});

// ── the list at a glance, and its controls ──────────────────────────────────

const failing = () => ({ code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" });

test("one failed poll keeps the list, marked stale; three in a row show the error", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a" })]);
  state.exec = failing;
  t.view.refresh(t.cx);
  await t.settle();
  let { texts, els } = t.render();
  assert.ok(els.has("row-a"), "the list stays");
  assert.ok(texts.includes("Docker didn't answer: this list may be out of date"));
  assert.match(els.get("stale").tip, /Cannot connect/);
  for (let i = 0; i < 2; i++) {
    t.view.refresh(t.cx);
    await t.settle();
  }
  ({ texts, els } = t.render());
  assert.ok(texts.includes("Docker isn't reachable"));
  assert.ok(!els.has("row-a"));
  await load(t, [psLine({ id: "a" })]);
  ({ texts, els } = t.render());
  assert.ok(els.has("row-a") && !els.has("stale"), "and it recovers");
});

test("with no list yet, the first failed poll shows the error", async () => {
  const t = makeView();
  state.exec = failing;
  t.view.refresh(t.cx);
  await t.settle();
  assert.ok(t.render().texts.includes("Docker isn't reachable"));
});

test("a hovered row shows a few buttons; the rest are behind ⋯", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a" }), psLine({ id: "z", state: "exited", status: "Exited (0) 2 hours ago" })]);
  t.view.hovered = "a";
  let { els } = t.render();
  for (const id of ["stop-a", "restart-a", "logs-a", "more-a"]) assert.ok(els.has(id), id);
  for (const id of ["pause-a", "sh-a", "inspect-a", "copy-a"]) assert.ok(!els.has(id), id);
  t.click("more-a");
  ({ els } = t.render());
  for (const id of ["pause-a", "sh-a", "inspect-a", "copy-a"]) assert.ok(els.has(id), id);
  els.get("row-a").hover(false, t.cx);
  assert.equal(t.view.rowMore, null, "leaving the row shuts it");
  t.view.hovered = "z";
  ({ els } = t.render());
  for (const id of ["start-z", "restart-z", "rm-z", "logs-z", "more-z"]) assert.ok(els.has(id), id);
});

test("the header's switch shows the three modes with their counts", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a" }), psLine({ id: "b", state: "exited", status: "Exited (2) 1 minute ago" })]);
  let { texts, els } = t.render();
  assert.ok(texts.includes("all 2") && texts.includes("running 1") && texts.includes("⚠ 1"));
  t.click("mode-running");
  assert.equal(t.view.mode, "running");
  t.click("problems");
  assert.equal(t.view.mode, "problems");
  ({ els } = t.render());
  t.click("problems");
  assert.equal(t.view.mode, "all", "⚠ again shows all");
  t.click("mode-all");
  assert.equal(t.view.mode, "all");
  assert.ok(!els.has("toggle-mode"));
});

test("stopping or restarting a whole project asks first", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "a", labels: COMPOSE("shop", "api") })]);
  t.view.hoveredGroup = "shop";
  for (const [id, verb, asks] of [["gstop-shop", "stop", "stop?"], ["grestart-shop", "restart", "restart?"]]) {
    t.render();
    t.click(id);
    await t.settle();
    assert.ok(!state.execs.some((e) => e.includes(verb)), `${verb}: not yet`);
    assert.ok(t.render().texts.includes(asks));
    t.click(id);
    await t.settle();
    assert.ok(state.execs.some((e) => e.join(" ") === `docker compose -p shop ${verb}`), verb);
  }
});

test("x and r stop and restart on a second press; x starts a stopped container at once", async () => {
  const t = makeView({ focused: true });
  await load(t, [psLine({ id: "a" }), psLine({ id: "z", state: "exited", status: "Exited (0) 2 hours ago" })]);
  const ran = (what) => state.execs.some((e) => e.join(" ") === what);
  t.view.selected = "a";
  t.key("x");
  await t.settle();
  assert.ok(!ran("docker stop a"));
  assert.ok(t.render().texts.includes("x again to stop"));
  t.key("x");
  await t.settle();
  assert.ok(ran("docker stop a"));
  t.key("r");
  assert.ok(t.render().texts.includes("r again to restart"));
  t.fire(); // no second press in time
  t.key("r");
  await t.settle();
  assert.ok(!ran("docker restart a"), "the first press had lapsed");
  t.key("r");
  await t.settle();
  assert.ok(ran("docker restart a"));
  t.view.selected = "z";
  t.key("x");
  await t.settle();
  assert.ok(ran("docker start z"));
});

test("arrows reach group headers: left folds, right and enter unfold, and the selection scrolls into view", async () => {
  const t = makeView({ focused: true });
  await load(t, [psLine({ id: "a", labels: COMPOSE("shop", "api") }), psLine({ id: "b", labels: COMPOSE("shop", "web") }), psLine({ id: "s" })]);
  t.key("down");
  assert.equal(t.view.selected, "a", "from nothing, the first row");
  assert.deepEqual(t.view.scroll.items, [1], "the list's second child: after its header");
  t.key("up");
  assert.equal(t.view.selected, "\u0001shop", "then the header above it");
  t.key("down");
  t.key("down");
  t.key("down");
  assert.equal(t.view.selected, "\u0001\u0000standalone", "headers are stops on the way down");
  t.view.selected = "b";
  t.key("left");
  assert.ok(t.view.collapsed.shop);
  assert.equal(t.view.selected, "\u0001shop");
  t.key("down");
  assert.equal(t.view.selected, "\u0001\u0000standalone", "a folded group's rows are skipped");
  t.key("up");
  t.key("right");
  assert.ok(!t.view.collapsed.shop);
  t.key("enter");
  assert.ok(t.view.collapsed.shop, "enter on a header folds it");
  t.key("l");
  assert.deepEqual(state.runs.at(-1).args.argv.slice(0, 5), ["docker", "compose", "-p", "shop", "logs"], "l on a header: the project's logs");
});

test("? shows what the keys do, from the keyboard or the footer", async () => {
  const t = makeView({ focused: true });
  await load(t, [psLine({ id: "a" })]);
  assert.ok(!t.render().els.has("help"));
  t.key("?", { key_char: "?" });
  const { els, texts } = t.render();
  assert.ok(els.has("help"));
  assert.ok(texts.includes("restart (press twice)"));
  t.key("escape");
  assert.ok(!t.render().els.has("help"));
  t.click("help-toggle");
  assert.ok(t.render().els.has("help"));
});

test("a row's status uses the dashboard's units, and tooltips carry the image and docker's own words", async () => {
  const t = makeView();
  await load(t, [
    psLine({ id: "a", name: "shop-api-1", image: "shop/api:1.2", status: "Up About a minute (health: starting)", labels: COMPOSE("shop", "api") }),
    psLine({ id: "b", name: "shop-db-1", status: "Up 3 hours", labels: COMPOSE("shop", "db") }),
    psLine({ id: "c", name: "shop-job-1", state: "exited", status: "Exited (0) 45 seconds ago", labels: COMPOSE("shop", "job") }),
  ]);
  const { texts, els } = t.render();
  assert.ok(texts.includes("Up 1 min (starting)"));
  assert.ok(texts.includes("Up 3 h"));
  assert.ok(texts.includes("Exited (0) 45 s ago"));
  assert.equal(els.get("name-a").tip, "shop-api-1\nshop/api:1.2\na");
  assert.match(els.get("status-a").tip, /^Up About a minute \(health: starting\)\nshop\/api:1\.2$/);
  assert.equal(els.get("gcount-shop").tip, "2 of 3 running");
});

test("an empty list offers the way out", async () => {
  const t = makeView();
  await load(t, [psLine({ id: "z", state: "exited", status: "Exited (0) 2 hours ago" })]);
  t.view.setMode("running", t.cx);
  assert.ok(t.render().texts.includes("No running containers"));
  t.click("empty-all");
  assert.equal(t.view.mode, "all");
  t.view.filter.set_value("nothing-like-this");
  t.view.query = "nothing-like-this";
  assert.ok(t.render().texts.includes("No matching containers"));
  t.click("empty-clear");
  assert.equal(t.view.query, "");
  assert.ok(t.render().els.has("row-z"));
});

// ── connectivity graph ───────────────────────────────────────────────────────

async function shopHere(here = true) {
  const t = makeView();
  if (here) for (const f of ["/w/shop/a.yml", "/w/shop/b.yml"]) state.files.add(f);
  await load(t, [
    psLine({ id: "a", labels: COMPOSE("shop", "api") }),
    psLine({ id: "w", labels: COMPOSE("shop", "web") }),
    psLine({ id: "solo" }),
  ]);
  return t;
}
const SHOP_INFO = { dir: "/w/shop", files: ["/w/shop/a.yml", "/w/shop/b.yml"], envFiles: ["/w/shop/.env"] };

test("the graph button shows only when the project's compose files are here", async () => {
  const t = await shopHere();
  t.view.hoveredGroup = "shop";
  const { els } = t.render();
  assert.equal(els.get("ggraph-shop").tip, "Connectivity graph (g)");

  const u = await shopHere(false);
  u.view.hoveredGroup = "shop";
  assert.ok(!u.render().els.has("ggraph-shop"));
});

test("the graph button opens the graph window and doesn't fold the group", async () => {
  const t = await shopHere();
  t.view.hoveredGroup = "shop";
  t.render();
  state.exec = (_c, args) => (args.includes("config")
    ? { code: 0, stdout: JSON.stringify({ services: { web: { depends_on: ["api"] }, api: {} } }), stderr: "" }
    : { code: 0, stdout: "", stderr: "" });
  t.click("ggraph-shop");
  t.click("ggraph-shop"); // a second click while compose is read opens nothing more
  await t.settle();
  assert.equal(state.overlays.length, 1);
  assert.deepEqual([state.overlays[0].width, state.overlays[0].height], [450, 200], "sized to its two boxes, not below the least");
  const spec = state.overlays[0];
  assert.equal(spec.mod, "container-corral");
  assert.equal(spec.kind, "window");
  assert.equal(spec.key, "corral-graph:shop");
  assert.ok(!("keep" in spec));
  assert.deepEqual(spec.props, { graph: { project: "shop", info: SHOP_INFO } });
  assert.ok(t.cx.stopped > 0);
  assert.ok(!t.view.collapsed.shop);
});

test("g opens the graph for the selected header, or the selected container's project", async () => {
  const t = await shopHere();
  t.view.selected = t.view.entries().find((e) => e.group?.name === "shop").key;
  t.key("g");
  await t.settle();
  t.view.selected = "w";
  t.key("g");
  await t.settle();
  assert.deepEqual([state.overlays[0].width, state.overlays[0].height], [760, 420], "compose said nothing: the usual size");
  assert.deepEqual(state.overlays.map((o) => o.key), ["corral-graph:shop", "corral-graph:shop"]);
});

test("g does nothing for standalone containers or when the files aren't here", async () => {
  const t = await shopHere();
  t.view.selected = "solo";
  t.key("g");
  const u = await shopHere(false);
  u.view.selected = "w";
  u.key("g");
  assert.equal(state.overlays.length, 0);
});

test("the help lists g", async () => {
  const t = await shopHere();
  t.view.help = true;
  const { texts } = t.render();
  assert.ok(texts.includes("g") && texts.includes("graph of the compose project"));
});
