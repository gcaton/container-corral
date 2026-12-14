import { test } from "node:test";
import assert from "node:assert/strict";
import { loadModule, state } from "./helpers.mjs";
import { reset } from "./stub.mjs";

const { composeGraph } = await loadModule("graph.js");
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
