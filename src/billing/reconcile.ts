import type { Db } from "../db/index.ts";

export interface InvoiceLine {
  attemptId: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costMicro: number;
}

export interface ReconcileSummary {
  matched: number;
  costMismatch: number;
  ambiguousBilled: number;
  ambiguousNotBilled: number;
  unknownAttempt: number;
  missingFromInvoice: number;
}

/** Stores invoice lines. Importing the same line again has no effect. */
/**
 * Stores invoice lines. Pass `periodEnd` when the invoice covers a closed period: the reconcile job then
 * checks our attempts up to that time. Without it, nothing is reconciled automatically.
 */
export function importInvoice(db: Db, provider: string, lines: InvoiceLine[], periodEnd?: number, now = Date.now()): Promise<number> {
  return db.tx(async (t) => {
    if (periodEnd !== undefined)
      await t.run("INSERT INTO invoice_periods (provider, period_end, imported_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING", [
        provider,
        periodEnd,
        now,
      ]);
    let added = 0;
    for (const l of lines)
      added += await t.run(
        "INSERT INTO provider_invoice_lines (provider, attempt_id, input_tokens, cached_input_tokens, output_tokens, cost_micro, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        [provider, l.attemptId, l.inputTokens, l.cachedInputTokens, l.outputTokens, l.costMicro, now],
      );
    return added;
  });
}

/**
 * Compares a provider's invoice with our attempts up to `through` (the invoice period end).
 * Resolves ambiguous attempts and records discrepancies. Running it again changes nothing.
 */
export function reconcile(db: Db, provider: string, through: number, now = Date.now()): Promise<ReconcileSummary> {
  const sum: ReconcileSummary = {
    matched: 0,
    costMismatch: 0,
    ambiguousBilled: 0,
    ambiguousNotBilled: 0,
    unknownAttempt: 0,
    missingFromInvoice: 0,
  };
  return db.tx(async (t) => {
    const flag = (kind: string, ref: string, expected: number, actual: number, detail: string | null) =>
      t.run(
        "INSERT INTO billing_discrepancies (kind, ref, expected_micro, actual_micro, detail, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        [kind, ref, expected, actual, detail, now],
      );
    const close = (invoiced: number, cost: number, id: string) =>
      t.run(
        "UPDATE attempts SET reconciled = 1, invoice_cost_micro = ?, provider_cost_micro = COALESCE(provider_cost_micro, ?) WHERE id = ?",
        [invoiced, cost, id],
      );

    const attempts = await t.all<{ id: string; expected: number | null; ambiguous: number; invoiced: number | null }>(
      `SELECT a.id, a.provider_cost_micro AS expected, a.ambiguous, l.cost_micro AS invoiced
       FROM attempts a LEFT JOIN provider_invoice_lines l ON l.provider = a.provider AND l.attempt_id = a.id
       WHERE a.provider = ? AND a.reconciled = 0 AND a.started_at <= ?
       FOR UPDATE OF a`,
      [provider, through],
    );

    for (const a of attempts) {
      if (a.invoiced === null) {
        if (a.expected === null) {
          sum.ambiguousNotBilled++;
        } else if (a.expected > 0) {
          sum.missingFromInvoice++;
          await flag("missing_from_invoice", a.id, a.expected, 0, "we recorded a cost, the provider did not bill it");
        } else {
          sum.matched++;
        }
        await close(0, 0, a.id);
        continue;
      }
      if (a.expected === null) {
        sum.ambiguousBilled++;
        if (a.invoiced > 0) await flag("ambiguous_billed", a.id, 0, a.invoiced, "provider billed an attempt whose result we never saw");
      } else if (a.expected !== a.invoiced) {
        sum.costMismatch++;
        await flag("cost_mismatch", a.id, a.expected, a.invoiced, null);
      } else {
        sum.matched++;
      }
      await close(a.invoiced, a.invoiced, a.id);
    }

    const unknown = await t.all<{ attempt_id: string; cost_micro: number }>(
      `SELECT l.attempt_id, l.cost_micro FROM provider_invoice_lines l
       LEFT JOIN attempts a ON a.id = l.attempt_id AND a.provider = l.provider
       WHERE l.provider = ? AND a.id IS NULL`,
      [provider],
    );
    for (const u of unknown) {
      if (await flag("unknown_attempt", u.attempt_id, 0, u.cost_micro, "invoice line with no attempt on our side")) sum.unknownAttempt++;
    }
    return sum;
  });
}

/** Reconciles every imported invoice period not yet reconciled, oldest first. Does nothing when there are none. */
export async function reconcilePending(db: Db, now = Date.now()): Promise<Record<string, ReconcileSummary>> {
  const periods = await db.all<{ provider: string; period_end: number }>(
    "SELECT provider, period_end FROM invoice_periods WHERE reconciled_at IS NULL ORDER BY period_end",
  );
  const out: Record<string, ReconcileSummary> = {};
  for (const p of periods) {
    out[p.provider] = await reconcile(db, p.provider, p.period_end, now);
    await db.run("UPDATE invoice_periods SET reconciled_at = ? WHERE provider = ? AND period_end = ?", [now, p.provider, p.period_end]);
  }
  return out;
}
