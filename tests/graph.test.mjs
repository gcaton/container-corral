import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModule, state } from "./helpers.mjs";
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
