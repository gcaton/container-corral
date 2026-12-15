import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModule, state, makeGraph, makeView, psLine } from "./helpers.mjs";
import { reset } from "./stub.mjs";

import { REFERENCE, bigGraph } from "./graph-fixture.mjs";

const { composeGraph, layoutGraph, HUB_MIN } = await loadModule("graph.js");
const { composeConfig, composeBuilds } = await loadModule("common.js");

const cfg = (services) => ({ services });
const INFO = { dir: "/p", files: ["/p/compose.yml"], envFiles: [] };

test("depends_on in map and list form, and links, give depends edges", () => {
  const g = composeGraph(cfg({
    web: { depends_on: { api: { condition: "service_started" } } },
    api: { depends_on: ["db"], links: ["cache:redis"] },
    db: {}, cache: {},
  }));
  assert.deepEqual(g.nodes.map((n) => n.name), ["api", "cache", "db", "web"]);
  assert.deepEqual(g.edges, [
    { from: "api", to: "cache", kind: "depends" },
    { from: "api", to: "db", kind: "depends" },
    { from: "web", to: "api", kind: "depends" },
  ]);
});

test("a name where a host goes is a mentions edge; a path or a longer name is not", () => {
  const env = (o) => ({ environment: o });
  const g = composeGraph(cfg({
    a: env({ U: "http://log:5341" }),
    b: env({ C: "Server=db,1433;User=sa" }),
    c: env({ Q: "amqp://u:p@rabbitmq" }),
    d: env({ H: "LOG" }),
    e: env({ P: "/var/log/app.log", D: "/data/db", S: "http://search-api:80/x" }),
    f: env({ S: "http://search:80" }),
    log: {}, db: {}, rabbitmq: {}, search: {}, "search-api": {},
  }));
  assert.deepEqual(g.edges.map((e) => `${e.from}>${e.to}:${e.kind}`), [
    "a>log:mentions", "b>db:mentions", "c>rabbitmq:mentions", "d>log:mentions",
    "e>search-api:mentions", "f>search:mentions",
  ]);
});

test("container_name and network aliases count as names; depends wins over mentions", () => {
  const g = composeGraph(cfg({
    api: { depends_on: ["db"], environment: { A: "tcp://sql:1433", B: "http://pg-main:5432", C: "http://db:1" } },
    db: { container_name: "pg-main", networks: { default: { aliases: ["sql"] } } },
  }));
  assert.deepEqual(g.edges, [{ from: "api", to: "db", kind: "depends" }]);
});

test("an alias alone is enough for a mentions edge", () => {
  const g = composeGraph(cfg({
    api: { environment: { A: "tcp://sql:1433" } },
    db: { networks: { default: { aliases: ["sql"] } } },
  }));
  assert.deepEqual(g.edges, [{ from: "api", to: "db", kind: "mentions" }]);
});

test("untidy configs don't throw", () => {
  const g = composeGraph(cfg({
    a: { environment: ["U=http://b:80", "EMPTY"], depends_on: ["ghost"] },
    b: { environment: { N: 5, Z: null } },
    c: null,
  }));
  assert.deepEqual(g.edges, [{ from: "a", to: "b", kind: "mentions" }]);
  assert.deepEqual(composeGraph({}), { nodes: [], edges: [] });
  assert.deepEqual(composeGraph(null), { nodes: [], edges: [] });
});

test("profile-only services are nodes like any other", () => {
  assert.equal(composeGraph(cfg({ a: {}, tools: { profiles: ["debug"] } })).nodes.length, 2);
});

test("composeConfig gives the parsed config, asking compose for every profile", async () => {
  reset();
  state.exec = () => ({ code: 0, stdout: JSON.stringify(cfg({ a: { build: {} }, b: {} })), stderr: "" });
  const r = await composeConfig("shop", INFO);
  assert.deepEqual(Object.keys(r.config.services), ["a", "b"]);
  const call = state.execs.at(-1);
  assert.equal(call[0], "docker");
  assert.deepEqual(call.slice(-5), ["--profile", "*", "config", "--format", "json"]);
  assert.deepEqual([...(await composeBuilds("shop", INFO))], [["a", true], ["b", false]]);
});

test("composeConfig reports a failed or unreadable config as an error; composeBuilds gives null", async () => {
  reset();
  state.exec = () => ({ code: 1, stdout: "", stderr: "yaml: line 3: bad indent" });
  assert.match((await composeConfig("shop", INFO)).error, /bad indent/);
  assert.equal(await composeBuilds("shop", INFO), null);
  state.exec = () => ({ code: 0, stdout: "not json", stderr: "" });
  assert.ok((await composeConfig("shop", INFO)).error);
  assert.equal(await composeBuilds("shop", INFO), null);
  state.exec = () => { throw new Error("no docker"); };
  assert.match((await composeConfig("shop", INFO)).error, /no docker/);
});

// A graph from "a>b" (depends) and "a>b?" (mentions), plus unlinked names.
function g(edges, extra = []) {
  const parsed = edges.map((e) => {
    const [from, to] = e.replace("?", "").split(">");
    return { from, to, kind: e.endsWith("?") ? "mentions" : "depends" };
  });
  const all = new Set([...extra, ...parsed.flatMap((e) => [e.from, e.to])]);
  return { nodes: [...all].map((name) => ({ name, aliases: [] })), edges: parsed };
}

test("a chain is one column per link, dependants on the left", () => {
  assert.deepEqual(layoutGraph(g(["web>api", "api>db"])).columns, [["web"], ["api"], ["db"]]);
});

test("a service used by HUB_MIN others becomes a hub: tags, no column, users not loose", () => {
  assert.equal(HUB_MIN, 6);
  const users = ["a", "b", "c", "d", "e", "f"];
  const l = layoutGraph(g(users.map((u) => `${u}>db`)));
  assert.deepEqual(l.hubs, [{ name: "db", count: 6, row: 0 }]);
  assert.deepEqual(l.columns, [users]);
  assert.deepEqual(l.loose, []);
  assert.deepEqual(l.tags.a, [{ hub: "db", kind: "depends" }]);
  assert.equal(l.edges.length, 6);
  assert.ok(l.edges.every((e) => e.hub));
});

test("one user short of HUB_MIN is an ordinary service with drawn edges", () => {
  const l = layoutGraph(g(["a>db", "b>db", "c>db", "d>db", "e>db"]));
  assert.deepEqual(l.hubs, []);
  assert.deepEqual(l.columns, [["a", "b", "c", "d", "e"], ["db"]]);
  assert.ok(l.edges.every((e) => !e.hub));
  assert.deepEqual(l.tags.a, []);
});

test("hubs are ordered by use, then name, and tags follow that order", () => {
  const seven = ["a", "b", "c", "d", "e", "f", "h"];
  const l = layoutGraph(g([...seven.map((u) => `${u}>log`), ...seven.slice(0, 6).flatMap((u) => [`${u}>db`, `${u}>amqp?`])]));
  assert.deepEqual(l.hubs.map((h) => `${h.name}:${h.count}:${h.row}`), ["log:7:0", "amqp:6:1", "db:6:2"]);
  assert.deepEqual(l.tags.a.map((t) => `${t.hub}:${t.kind}`), ["log:depends", "amqp:mentions", "db:depends"]);
});

test("a hub's own links are drawn, and it stays out of the columns", () => {
  const l = layoutGraph(g([..."abcdef"].map((u) => `${u}>db`).concat("db>vault")));
  assert.ok(!l.columns.flat().includes("db"));
  assert.ok(l.columns.flat().includes("vault"));
  assert.deepEqual(l.edges.find((e) => e.from === "db"), { from: "db", to: "vault", kind: "depends", hub: false });
});

test("a cycle through mentions edges still lays out, and both edges are kept", () => {
  const l = layoutGraph(g(["a>b", "b>a?", "b>c"]));
  assert.deepEqual(l.columns, [["a"], ["b"], ["c"]]);
  assert.equal(l.edges.length, 3);
});

test("services with no edges go to loose, alphabetical", () => {
  const l = layoutGraph(g(["a>b"], ["z", "m"]));
  assert.deepEqual(l.loose, ["m", "z"]);
  assert.deepEqual(l.columns, [["a"], ["b"]]);
});

test("rows are ordered to keep lines short", () => {
  // Alphabetical would put a and c (both use q) either side of b (uses p).
  assert.deepEqual(layoutGraph(g(["a>q", "b>p", "c>q", "d>p"])).columns, [["b", "d", "a", "c"], ["p", "q"]]);
});

test("services with no link inside the columns sit below the ones that have", () => {
  // b and y only use the hub; alphabetical would put b between x and z.
  const hub = [..."abcxyz"].map((u) => `${u}>db`);
  assert.deepEqual(layoutGraph(g([...hub, "a>x", "c>z"])).columns, [["a", "c"], ["x", "z", "b", "y"]]);
});

test("uses and usedBy list neighbours", () => {
  const l = layoutGraph(g(["a>b", "c>b"]));
  assert.deepEqual(l.usedBy.b, ["a", "c"]);
  assert.deepEqual(l.uses.a, ["b"]);
  assert.deepEqual(l.uses.b, []);
});

test("the same graph always gives the same layout, whatever the input order", () => {
  const edges = ["web>api", "api>db", "jobs>api", "jobs>ref", "api>ref"];
  assert.deepEqual(layoutGraph(g(edges)), layoutGraph(g([...edges].reverse())));
});

test("empty and single-service graphs", () => {
  assert.deepEqual(layoutGraph({ nodes: [], edges: [] }).columns, []);
  const solo = layoutGraph(g([], ["solo"]));
  assert.deepEqual(solo.loose, ["solo"]);
  assert.deepEqual(solo.columns, []);
});

test("the reference shape: 28 services, three hubs, 8 drawn edges, 8 loose", () => {
  const l = layoutGraph(composeGraph(REFERENCE));
  assert.deepEqual(l.hubs.map((h) => `${h.name}:${h.count}`), ["logs:14", "store:12", "queue:10"]);
  assert.equal(l.edges.length, 44);
  assert.equal(l.edges.filter((e) => !e.hub).length, 8);
  assert.equal(l.edges.filter((e) => e.kind === "mentions").length, 1);
  assert.equal(l.loose.length, 8);
  assert.equal(l.columns.flat().length, 17);
  assert.deepEqual(l.columns.at(-1).includes("catalog-api"), true);
});

test("200 services and 600 edges lay out in under a second", () => {
  const big = bigGraph(200, 600);
  const t = performance.now();
  const l = layoutGraph(big);
  assert.ok(performance.now() - t < 1000);
  assert.equal(l.columns.flat().length + l.loose.length + l.hubs.length, 200);
});

// The graph window for project "shop". `answers` can replace what compose
// config and docker ps say later on.
async function open(services, ps = []) {
  const answers = { config: { code: 0, stdout: JSON.stringify({ services }), stderr: "" }, ps: { code: 0, stdout: ps.join("\n"), stderr: "" } };
  const t = await makeGraph({ graph: { project: "shop", info: INFO }, overlay: "o1" }, { live: true });
  t.answers = answers;
  await t.settle(); // init's own first reads, answered with nothing
  state.execs.length = 0;
  state.exec = (_cmd, args) => (args.includes("config") ? answers.config : args[0] === "ps" ? answers.ps : { code: 0, stdout: "", stderr: "" });
  t.view.load(t.cx);
  t.view.poll(t.cx);
  await t.settle();
  return t;
}
const calls = (word) => state.execs.filter((c) => c.includes(word));
const dep = (...names) => ({ depends_on: names });
// a..f depend on db (a hub); web depends on a.
const hubServices = () => ({ ...Object.fromEntries([..."abcdef"].map((n) => [n, dep("db")])), web: dep("a"), db: {} });
const box = (service, extra = {}) => psLine({ id: `${service}1`, name: `shop-${service}-1`, labels: `com.docker.compose.project=shop,com.docker.compose.service=${service}`, ...extra });

test("boxes, hubs and tags render with ids; hub edges are not drawn at rest", async () => {
  const t = await open(hubServices());
  const { els } = t.render();
  assert.ok(els.has("gn-web") && els.has("gn-a") && els.has("gh-db") && els.has("gt-a-db"));
  assert.ok(!els.has("gn-db"));
  assert.equal(els.get("gt-a-db").tip, "depends on db");
  assert.deepEqual(t.view.drawnEdges(), [{ from: "web", to: "a", kind: "depends", lit: false }]);
});

test("hovering a hub draws its edges lit; leaving hides them", async () => {
  const t = await open(hubServices());
  t.render();
  t.hover("gh-db");
  const drawn = t.view.drawnEdges();
  assert.equal(drawn.length, 7);
  assert.deepEqual(drawn.filter((e) => e.lit).map((e) => e.to), Array(6).fill("db"));
  t.render();
  t.hover("gh-db", false);
  assert.equal(t.view.drawnEdges().length, 1);
});

test("hovering a tag draws just that link", async () => {
  const t = await open(hubServices());
  t.render();
  t.hover("gt-c-db");
  assert.deepEqual(t.view.drawnEdges().filter((e) => e.lit), [{ from: "c", to: "db", kind: "depends", lit: true }]);
});

test("hovering a box lights only its own edges", async () => {
  const t = await open({ web: dep("api"), api: dep("ref"), jobs: dep("ref"), ref: {} });
  t.render();
  t.hover("gn-api");
  assert.deepEqual(t.view.drawnEdges().map((e) => `${e.from}>${e.to}:${e.lit}`), ["api>ref:true", "jobs>ref:false", "web>api:true"]);
});

test("a box's tooltip says what it depends on, mentions and is used by", async () => {
  const t = await open({ web: dep("api"), api: { depends_on: ["ref"], environment: { U: "http://mail:25" } }, ref: {}, mail: {} });
  const { els } = t.render();
  const tip = els.get("gn-api").tip;
  assert.match(tip, /depends on: ref/);
  assert.match(tip, /mentions: mail/);
  assert.match(tip, /used by: web/);
  assert.doesNotMatch(els.get("gn-web").tip, /used by|mentions/);
});

test("a box shows state and ports; none is 'not created'; several is ×N with the worst state", async () => {
  const t = await open({ web: dep("api"), api: dep("db"), db: {} }, [
    box("web", { ports: "0.0.0.0:8080->80/tcp" }),
    box("api"), box("api", { id: "api2", name: "shop-api-2", state: "exited", status: "Exited (1) 2 minutes ago" }),
  ]);
  const { els, texts } = t.render();
  assert.ok(texts.includes("8080"));
  assert.match(els.get("gn-web").tip, /running/);
  assert.match(els.get("gn-db").tip, /not created/);
  assert.ok(texts.includes("×2"));
  assert.match(els.get("gn-api").tip, /exited/);
});

test("a container whose service isn't in the config is ignored", async () => {
  const t = await open({ web: {} }, [box("web"), box("ghost")]);
  const { els } = t.render();
  assert.ok(els.has("gn-web") && !els.has("gn-ghost"));
});

test("clicking a box with one container opens its dashboard; with none or several does nothing", async () => {
  const t = await open({ web: dep("api"), api: dep("db"), db: {} }, [box("web"), box("api"), box("api", { id: "api2", name: "shop-api-2" })]);
  state.hc = (args) => ({ code: 0, stdout: JSON.stringify(args[0] === "ls" ? { terminals: [] } : { address: "t9", state: "live" }), stderr: "" });
  t.render();
  t.click("gn-db");
  t.click("gn-api");
  await t.settle();
  assert.equal(state.overlays.length, 0);
  t.click("gn-web");
  await t.settle();
  assert.equal(state.overlays.length, 1);
  assert.match(state.overlays[0].key, /^corral:shop-web-1/);
});

test("the header counts services and links, and close and escape close the overlay", async () => {
  const t = await open(hubServices());
  const { texts } = t.render();
  assert.ok(texts.includes("8 services, 7 links"));
  assert.ok(texts.includes("depends on") && texts.includes("mentioned in config"));
  t.click("g-close");
  t.key("escape");
  assert.deepEqual(state.closed, ["o1", "o1"]);
});

test("a failed compose config shows its error and a refresh, and no notification", async () => {
  const t = await open({ web: {} });
  t.answers.config = { code: 1, stdout: "", stderr: "yaml: line 3: bad indent" };
  t.render();
  t.click("g-refresh");
  await t.settle();
  const { texts, els } = t.render();
  assert.ok(texts.some((x) => x.includes("docker compose couldn't read this project's files")));
  assert.ok(els.has("g-refresh") && !els.has("gn-web"));
  assert.equal(state.notes.length, 0);
});

test("compose's own error text is never shown: it can quote an environment value", async () => {
  const t = await open({ web: {} });
  // What compose really prints for DB_PASSWORD: "hunter2${oops".
  t.answers.config = { code: 1, stdout: "", stderr: "invalid interpolation format for services.api.environment.DB_PASSWORD.\nYou may need to escape any $ with another $.\nhunter2${oops" };
  t.render();
  t.click("g-refresh");
  await t.settle();
  const { texts, els } = t.render();
  const all = JSON.stringify([texts, [...els.values()].map((e) => e.tip)]);
  assert.ok(!all.includes("hunter2"));
  assert.ok(all.includes("/p"), "it says where to run compose config to see why");
  t.answers.config = { code: 0, stdout: "not json: hunter2", stderr: "" };
  t.click("g-refresh");
  await t.settle();
  assert.ok(!JSON.stringify(t.render().texts).includes("hunter2"));
});

test("a failure while working the graph out shows a line, not an empty or old picture", async () => {
  const t = await open({ web: dep("api"), api: {} });
  t.view.build = () => { throw new Error("boom hunter2"); };
  t.render();
  t.click("g-refresh");
  await t.settle();
  const { texts, els } = t.render();
  assert.ok(texts.includes("Couldn't work out this project's graph."));
  assert.ok(!els.has("gn-web"));
  assert.ok(!JSON.stringify(texts).includes("hunter2"));
});

test("services named like built-in object members are ordinary services", async () => {
  const t = await open({ constructor: dep("toString"), toString: {}, valueOf: {}, __proto__x: {} },
    [box("constructor"), box("valueOf")]);
  const { els } = t.render();
  assert.ok(els.has("gn-constructor") && els.has("gn-toString") && els.has("gn-valueOf"));
  assert.match(els.get("gn-constructor").tip, /running/);
  assert.match(els.get("gn-toString").tip, /not created/);
  assert.deepEqual(t.view.drawnEdges().map((e) => `${e.from}>${e.to}`), ["constructor>toString"]);
});

test("a hub that uses another hub carries its tag too", async () => {
  const users = [..."abcdef"];
  const t = await open({ ...Object.fromEntries(users.map((n) => [n, dep("db", "log")])), log: dep("db"), db: {} });
  const { els } = t.render();
  assert.ok(els.has("gh-log") && els.has("gh-db"));
  assert.equal(els.get("gt-log-db").tip, "depends on db");
});

test("leaving a tag while still on its box goes back to the box's highlight", async () => {
  const t = await open({ ...hubServices() });
  t.render();
  t.hover("gn-a");
  t.hover("gt-a-db");
  assert.deepEqual(t.view.drawnEdges().filter((e) => e.lit).map((e) => `${e.from}>${e.to}`), ["a>db"]);
  t.hover("gt-a-db", false);
  assert.deepEqual(t.view.drawnEdges().map((e) => `${e.from}>${e.to}:${e.lit}`), ["web>a:true"]);
  t.hover("gn-a", false);
  assert.deepEqual(t.view.drawnEdges().map((e) => e.lit), [false]);
});

test("no edges: the boxes and the 'No links are declared' line", async () => {
  const t = await open({ web: {}, api: {} });
  const { texts, els } = t.render();
  assert.ok(els.has("gn-web") && els.has("gn-api"));
  assert.ok(texts.includes("No links are declared in this project's compose files."));
});

test("refresh after the hovered service is gone clears hover and doesn't throw", async () => {
  const t = await open({ web: dep("api"), api: {} });
  t.render();
  t.hover("gn-api");
  t.answers.config = { code: 0, stdout: JSON.stringify({ services: { web: {} } }), stderr: "" };
  t.click("g-refresh");
  await t.settle();
  assert.deepEqual(t.view.drawnEdges(), []);
  assert.ok(t.render().els.has("gn-web"));
  t.answers.config = { code: 0, stdout: JSON.stringify({ services: {} }), stderr: "" };
  t.click("g-refresh");
  await t.settle();
  assert.ok(t.render().texts.includes("No services in this project's compose files."));
});

test("a failed docker ps keeps the last states", async () => {
  const t = await open({ web: {} }, [box("web")]);
  t.answers.ps = { code: 1, stdout: "", stderr: "daemon busy" };
  t.tick();
  await t.settle();
  assert.match(t.render().els.get("gn-web").tip, /running/);
});

test("the state poll runs docker ps with the project filter and never re-reads the config", async () => {
  const t = await open({ web: {} });
  const before = calls("ps").length;
  t.tick();
  await t.settle();
  assert.equal(calls("ps").length, before + 1);
  assert.ok(calls("ps").at(-1).includes("label=com.docker.compose.project=shop"));
  assert.equal(calls("config").length, 1);
});

test("a check loads nothing and starts no timer", async () => {
  const t = await makeGraph({ graph: { project: "shop", info: INFO } });
  await t.settle();
  t.tick();
  assert.equal(state.execs.length, 0);
  t.render();
});

test("no environment value reaches any text or tooltip", async () => {
  const t = await open({ api: { environment: { DSN: "postgres://u:hunter2@db:5432/x" } }, db: {} });
  t.render();
  t.hover("gn-api");
  const { texts, els } = t.render();
  const all = JSON.stringify([texts, [...els.values()].map((e) => e.tip)]);
  assert.ok(all.includes("mentions: db"));
  assert.ok(!all.includes("hunter2") && !all.includes("postgres"));
});

test("main.js delegates to Graph when props().graph is set", () => {
  const t = makeView({ props: { graph: { project: "shop", info: INFO }, overlay: "o1" } });
  assert.ok(t.render().els.has("g-close"));
  t.key("escape");
  assert.deepEqual(state.closed, ["o1"]);
});

test("hub tags are squares; the state dot is round and comes first on boxes and hubs alike", async () => {
  const t = await open(hubServices());
  const { els } = t.render();
  assert.ok(els.get("gt-a-db").rounded <= 2);
  for (const id of ["gn-a", "gh-db"]) {
    const kids = els.get(id).kids;
    assert.equal(kids[0].rounded, 4, id);
    // nothing else round: a hub has no second dot
    assert.equal(kids.filter((k) => k.rounded === 4).length, 1, id);
  }
});

test("boxes are as wide as the longest name needs, within limits", async () => {
  const short = await open({ web: dep("api"), api: {} });
  assert.equal(short.view.placed.at.web.w, 168);
  const long = await open({ ...hubServices(), "crm-integration-webhooks": dep("a") });
  const at = long.view.placed.at;
  assert.ok(at.web.w > 168 && at.web.w <= 280);
  assert.equal(at.web.w, at["crm-integration-webhooks"].w);
  assert.equal(at.a.x - at["crm-integration-webhooks"].x, at.web.w + 76);
  const huge = await open({ ["x".repeat(80)]: dep("api"), api: {} });
  assert.equal(huge.view.placed.at.api.w, 280);
});

test("the window is as big as the graph, up to a share of Herdr's window", async () => {
  const { graphSize } = await loadModule("graph.js");
  const big = graphSize(REFERENCE);
  assert.ok(big.width > 760 && big.width < 1500 && big.height > 420 && big.height < 900, JSON.stringify(big));
  assert.deepEqual(graphSize(REFERENCE, { width: 1000, height: 500 }), { width: 920, height: 450 });
  assert.deepEqual(graphSize({ services: { a: {} } }), { width: 420, height: 200 });
});

test("a hub's links show as strands until it is hovered; unlinked services are one-line chips", async () => {
  const t = await open({ ...hubServices(), lone: {} });
  t.render();
  assert.equal(t.view.strands().length, 6);
  assert.ok(t.view.strands().every((e) => e.to === "db" && e.faint));
  t.hover("gh-db");
  assert.deepEqual(t.view.strands(), [], "drawn lit instead");
  t.hover("gh-db", false);
  t.hover("gt-c-db");
  assert.equal(t.view.strands().length, 5, "one lit by its tag");
  assert.ok(t.view.placed.at.lone.h < t.view.placed.at.web.h);
});
