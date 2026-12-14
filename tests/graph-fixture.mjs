// A made-up compose config shaped like a real mid-sized project: 28 services,
// three services nearly everything uses, a few real chains, and 8 services
// that declare no links.

const svc = (deps = [], environment = {}) => ({ depends_on: Object.fromEntries(deps.map((d) => [d, { condition: "service_started" }])), environment });
const DSN = { DB: "Server=store,1433;Database=shop", SEQ: "http://logs:5341" };

export const REFERENCE = {
  services: {
    "orders-api": svc(["store", "logs", "queue", "catalog-api"], DSN),
    "orders-web": svc(["orders-api"]),
    "notify-api": svc(["store", "logs", "queue", "sms-mock"], DSN),
    "crm-api": svc(["store", "logs"], DSN),
    "crm-web": svc(["crm-api", "store", "logs"]),
    "catalog-api": svc(["store", "logs", "queue"], DSN),
    gateway: svc(["store", "logs"], DSN),
    "jobs-api": svc(["store", "logs", "queue", "catalog-api"], DSN),
    "planning-api": svc(["store", "logs", "queue"], DSN),
    "pricing-api": svc(["store", "logs", "queue"], DSN),
    "admin-api": svc(["store", "logs", "queue"], DSN),
    "admin-web": svc(["admin-api"], { SEQ: "http://logs:5341", LOG_DIR: "/var/logs/admin" }),
    "search-api": svc(["store", "logs", "queue"], DSN),
    "search-web": svc(["search-api"]),
    "staff-api": svc(["store", "logs", "queue", "catalog-api"], DSN),
    "hooks-api": svc(["logs", "queue"]),
    "sms-mock": svc(),
    store: svc(), logs: svc(), queue: svc(),
    landing: svc(), "admin-ui": svc(), "shop-ui": svc(), "shop-ui-next": svc(),
    mailer: svc(), tunnel: svc(), seeder: svc(), "sms-cli": svc(),
  },
};

// n services, about m edges, each from a lower to a higher index; the same every run.
export function bigGraph(n, m) {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const name = (i) => `s${String(i).padStart(3, "0")}`;
  const seen = new Set();
  const edges = [];
  for (let k = 0; k < m; k++) {
    const a = Math.floor(rnd() * (n - 1));
    const b = a + 1 + Math.floor(rnd() * (n - 1 - a));
    if (seen.has(`${a}>${b}`)) continue;
    seen.add(`${a}>${b}`);
    edges.push({ from: name(a), to: name(b), kind: "depends" });
  }
  return { nodes: Array.from({ length: n }, (_, i) => ({ name: name(i), aliases: [] })), edges };
}
