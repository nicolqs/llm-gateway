// Writes the Grafana dashboards. Every panel is SQL on the gateway's own tables.
import { writeFileSync } from "node:fs";

interface Panel {
  title: string;
  sql: string;
  unit?: string;
  type?: "timeseries" | "stat" | "table";
  w?: number;
}

const datasource = { type: "grafana-postgresql-datasource", uid: "postgres" };

function dashboard(uid: string, title: string, panels: Panel[]) {
  let x = 0;
  let y = 0;
  return {
    uid,
    title,
    schemaVersion: 39,
    refresh: "1m",
    time: { from: "now-6h", to: "now" },
    tags: ["llm-gateway"],
    panels: panels.map((p, i) => {
      const w = p.w ?? 12;
      if (x + w > 24) {
        x = 0;
        y += 8;
      }
      const gridPos = { x, y, w, h: 8 };
      x += w;
      const type = p.type ?? "timeseries";
      return {
        id: i + 1,
        title: p.title,
        type,
        datasource,
        gridPos,
        fieldConfig: { defaults: { unit: p.unit ?? "short" }, overrides: [] },
        targets: [{ refId: "A", datasource, rawQuery: true, format: type === "timeseries" ? "time_series" : "table", rawSql: p.sql }],
      };
    }),
  };
}

/** One value per time bucket and metric, from a table whose timestamps are in milliseconds. */
const series = (table: string, at: string, metric: string, value: string, where = "TRUE") =>
  `SELECT $__unixEpochGroupAlias(${at} / 1000, $__interval), ${metric} AS metric, ${value} AS value FROM ${table} WHERE $__unixEpochFilter(${at} / 1000) AND ${where} GROUP BY 1, 2 ORDER BY 1`;
const quantile = (q: number, col: string) => `percentile_cont(${q}) WITHIN GROUP (ORDER BY ${col})`;

const dashboards = [
  dashboard("gw-provider-health", "Provider health", [
    { title: "Attempts by endpoint and status", sql: series("attempts", "started_at", "endpoint_id || ' ' || status", "COUNT(*)") },
    {
      title: "Failed attempts by error code",
      sql: series("attempts", "started_at", "endpoint_id || ' ' || COALESCE(error_code, 'none')", "COUNT(*)", "status <> 'success'"),
    },
    {
      title: "Success ratio by endpoint",
      sql: series("attempts", "started_at", "endpoint_id", "AVG((status = 'success')::int)", "status NOT IN ('cancelled', 'rejected')"),
      unit: "percentunit",
    },
    {
      title: "Upstream time to first token, p95",
      sql: series("attempts", "started_at", "endpoint_id", quantile(0.95, "ttft_ms"), "ttft_ms IS NOT NULL"),
      unit: "ms",
    },
    {
      title: "Output tokens per second, p50",
      sql: series(
        "attempts",
        "started_at",
        "endpoint_id",
        quantile(0.5, "output_tokens * 1000.0 / (duration_ms - ttft_ms)"),
        "status = 'success' AND duration_ms > ttft_ms",
      ),
    },
    {
      title: "Share of served requests",
      sql: `SELECT time, metric, value / SUM(value) OVER (PARTITION BY time) AS value FROM (${series("usage_events", "created_at", "endpoint_id", "COUNT(*)")}) t ORDER BY 1`,
      unit: "percentunit",
    },
  ]),
  dashboard("gw-spend", "Spending", [
    {
      title: "Customer charges",
      sql: series(
        "usage_events JOIN requests q ON q.id = request_id",
        "usage_events.created_at",
        "q.model",
        "SUM(customer_charge_micro) / 1e6",
      ),
      unit: "currencyUSD",
    },
    {
      title: "Provider cost",
      sql: series("usage_events", "created_at", "endpoint_id", "SUM(provider_cost_micro) / 1e6"),
      unit: "currencyUSD",
    },
    {
      title: "Output tokens",
      sql: series("usage_events", "created_at", "endpoint_id", "SUM(output_tokens)"),
    },
    {
      title: "Top accounts by charge",
      sql: "SELECT a.name, COUNT(*) AS requests, SUM(u.customer_charge_micro) / 1e6 AS usd FROM usage_events u JOIN accounts a ON a.id = u.account_id WHERE $__unixEpochFilter(u.created_at / 1000) GROUP BY a.id ORDER BY 3 DESC LIMIT 20",
      type: "table",
    },
    {
      title: "Billing discrepancies",
      sql: "SELECT kind, COUNT(*) AS count FROM billing_discrepancies GROUP BY 1",
      type: "table",
      w: 8,
    },
    {
      title: "Credit on hold",
      sql: "SELECT COALESCE(SUM(reserved_micro), 0) / 1e6 AS usd FROM accounts",
      type: "stat",
      unit: "currencyUSD",
      w: 8,
    },
    {
      title: "Holds past their expiry",
      sql: "SELECT COUNT(*) AS holds FROM reservations WHERE status = 'held' AND expires_at < EXTRACT(EPOCH FROM now()) * 1000",
      type: "stat",
      w: 8,
    },
  ]),
  dashboard("gw-slo", "System SLOs", [
    { title: "Requests by outcome", sql: series("requests", "created_at", "COALESCE(outcome, status)", "COUNT(*)") },
    {
      title: "Success ratio of admitted requests",
      sql: series("requests", "created_at", "'success ratio'::text", "AVG((outcome = 'success')::int)", "outcome <> 'client_disconnect'"),
      unit: "percentunit",
    },
    {
      title: "Failed requests by error code",
      sql: series("requests", "created_at", "error_code", "COUNT(*)", "error_code IS NOT NULL"),
    },
    {
      title: "End-to-end duration, p95",
      sql: series("requests", "created_at", "model", quantile(0.95, "closed_at - created_at"), "status = 'settled'"),
      unit: "ms",
    },
  ]),
];

for (const d of dashboards) {
  writeFileSync(new URL(`../ops/grafana/dashboards/${d.uid}.json`, import.meta.url), `${JSON.stringify(d, null, 2)}\n`);
}
