import type { FastifyAdapter } from "@nestjs/platform-fastify";
import {
  summarizeCommercial,
  toCsv,
  type CommercialEntry,
  type CommercialSummary,
} from "@demandda/domain/commercial-analytics";
import { digest, type IdentityStore } from "./store.js";
import { readSessionCookie } from "./session-cookie.js";

// Commercial analytics for the pilot. Every member may read them. The guarded
// workspace_analytics function returns raw rows only; aggregation and CSV
// formatting happen in the domain module, where formula-safe cells are produced.

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const currency = /^[A-Za-z]{3}$/;

type RawEntry = {
  amountMicro: string;
  currency: string;
  source: string | null;
  reconciled: boolean;
};
type RawResult =
  | { code: string }
  | { data: { entries: RawEntry[]; truncated: boolean; generatedAt: string } };

const errors: Record<string, number> = {
  UNAUTHENTICATED: 401,
  WORKSPACE_NOT_FOUND: 404,
  INVALID_ANALYTICS_QUERY: 422,
};

async function loadEntries(
  store: IdentityStore,
  session: string,
  workspaceId: string,
): Promise<RawResult> {
  const { rows } = await store.pool.query<{ result: RawResult }>(
    "SELECT workspace_analytics($1,$2::uuid) AS result",
    [digest(session), workspaceId],
  );
  return rows[0].result;
}

function toCommercial(entries: RawEntry[]): CommercialEntry[] {
  return entries.map((entry) => ({
    amountMicro: BigInt(entry.amountMicro),
    currency: entry.currency,
    source: entry.source,
    reconciled: entry.reconciled,
  }));
}

// BigInt values are sent as decimal strings so that no precision is lost in JSON.
function serialize(summary: CommercialSummary) {
  return {
    currencyFilter: summary.currencyFilter,
    totals: summary.totals.map((t) => ({
      currency: t.currency,
      knownMicro: t.knownMicro.toString(),
      unknownMicro: t.unknownMicro.toString(),
      reconciledMicro: t.reconciledMicro.toString(),
      unreconciledMicro: t.unreconciledMicro.toString(),
      entryCount: t.entryCount,
    })),
    knownSources: summary.knownSources.map((s) => ({
      source: s.source,
      currency: s.currency,
      amountMicro: s.amountMicro.toString(),
    })),
    reconciliation: summary.reconciliation,
  };
}

function parseCurrency(value: unknown): string | undefined | null {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string" || !currency.test(value)) return null;
  return value.toUpperCase();
}

export function registerAnalytics(
  adapter: FastifyAdapter,
  store: IdentityStore | null,
) {
  const server = adapter.getInstance();

  server.route<{
    Params: { id: string };
    Querystring: { currency?: string };
  }>({
    method: "GET",
    url: "/api/v1/workspaces/:id/analytics",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const filter = parseCurrency(request.query.currency);
      if (filter === null)
        return reply.code(422).send({ code: "INVALID_ANALYTICS_QUERY" });
      try {
        const result = await loadEntries(store, session, request.params.id);
        if ("code" in result)
          return reply.code(errors[result.code] ?? 422).send(result);
        const summary = summarizeCommercial(
          toCommercial(result.data.entries),
          filter,
        );
        return reply.code(200).send({
          data: {
            ...serialize(summary),
            truncated: result.data.truncated,
            generatedAt: result.data.generatedAt,
          },
        });
      } catch {
        return reply.code(503).send({ code: "ANALYTICS_SERVICE_UNAVAILABLE" });
      }
    },
  });

  server.route<{
    Params: { id: string };
    Querystring: { currency?: string };
  }>({
    method: "GET",
    url: "/api/v1/workspaces/:id/analytics/export.csv",
    async handler(request, reply) {
      const session = readSessionCookie(request.headers.cookie);
      if (!store || !session)
        return reply.code(401).send({ code: "UNAUTHENTICATED" });
      if (!uuid.test(request.params.id))
        return reply.code(404).send({ code: "WORKSPACE_NOT_FOUND" });
      const filter = parseCurrency(request.query.currency);
      if (filter === null)
        return reply.code(422).send({ code: "INVALID_ANALYTICS_QUERY" });
      try {
        const result = await loadEntries(store, session, request.params.id);
        if ("code" in result)
          return reply.code(errors[result.code] ?? 422).send(result);
        const summary = summarizeCommercial(
          toCommercial(result.data.entries),
          filter,
        );
        const rows: (string | number)[][] = [];
        for (const t of summary.totals) {
          rows.push([
            "TOTAL_KNOWN",
            t.currency,
            "",
            t.knownMicro.toString(),
            t.entryCount,
          ]);
          rows.push([
            "TOTAL_UNKNOWN",
            t.currency,
            "",
            t.unknownMicro.toString(),
            t.entryCount,
          ]);
          rows.push([
            "TOTAL_RECONCILED",
            t.currency,
            "",
            t.reconciledMicro.toString(),
            t.entryCount,
          ]);
          rows.push([
            "TOTAL_UNRECONCILED",
            t.currency,
            "",
            t.unreconciledMicro.toString(),
            t.entryCount,
          ]);
        }
        for (const s of summary.knownSources) {
          rows.push([
            "SOURCE",
            s.currency,
            s.source,
            s.amountMicro.toString(),
            "",
          ]);
        }
        rows.push([
          "RECONCILIATION",
          filter ?? "",
          summary.reconciliation.state,
          "",
          summary.reconciliation.reconciledCount +
            summary.reconciliation.unreconciledCount,
        ]);
        const body = toCsv(
          ["row_type", "currency", "source", "amount_micro", "entry_count"],
          rows,
        );
        return reply
          .code(200)
          .header("Content-Type", "text/csv; charset=utf-8")
          .header(
            "Content-Disposition",
            'attachment; filename="commercial-analytics.csv"',
          )
          .header("Cache-Control", "no-store")
          .send(body);
      } catch {
        return reply.code(503).send({ code: "ANALYTICS_SERVICE_UNAVAILABLE" });
      }
    },
  });
}
