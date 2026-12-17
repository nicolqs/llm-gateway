// Failover experiment: steady streaming users, one of three endpoints goes down, then comes back.
import { mockEndpoint, readSse, startHarness, user } from "../test/helpers.ts";

const USERS = Number(process.env.USERS ?? 50);
const TARGET = "mock-a/mock-chat";
const OUTAGE_AT = 5000;
const RESTORE_AT = 15_000;
const END_AT = 35_000;
const PROVIDERS = ["mock-a", "mock-b", "mock-c"];

const h = await startHarness((u) => PROVIDERS.map((p) => mockEndpoint(u, p)));
for (const p of PROVIDERS) h.control(p, { ttftMs: 100, tokensPerSec: 100, outputTokens: 30 });

const t0 = Date.now();
const at = () => Date.now() - t0;
const results: { t: number; ok: boolean }[] = [];
const states: { t: number; state: string }[] = [];
const poll = setInterval(() => {
  h.gate.router.tick();
  states.push({ t: at(), state: h.gate.breaker.state(TARGET) });
}, 100);
setTimeout(() => h.control("mock-a", { down: true }), OUTAGE_AT);
setTimeout(() => h.control("mock-a", { down: false }), RESTORE_AT);

let n = 0;
await Promise.all(
  Array.from({ length: USERS }, async () => {
    while (at() < END_AT) {
      const t = at();
      const { done } = await readSse(await h.chat({ model: "mock/chat", stream: true, messages: user(`failover ${n++}`) }));
      results.push({ t, ok: done });
    }
  }),
);
clearInterval(poll);
await h.close();

const first = (state: string, after: number) => states.find((s) => s.t >= after && s.state === state)?.t;
const during = results.filter((r) => r.t >= OUTAGE_AT && r.t < RESTORE_AT);
const opened = first("open", OUTAGE_AT);
const closed = first("closed", RESTORE_AT);
console.log(
  JSON.stringify({
    users: USERS,
    requests: results.length,
    failed: results.filter((r) => !r.ok).length,
    requests_during_outage: during.length,
    failed_during_outage: during.filter((r) => !r.ok).length,
    breaker_open_after_ms: opened && opened - OUTAGE_AT,
    breaker_closed_after_restore_ms: closed && closed - RESTORE_AT,
  }),
);
