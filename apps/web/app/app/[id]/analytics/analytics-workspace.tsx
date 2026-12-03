"use client";
import { useState } from "react";

export type AnalyticsTotal = {
  currency: string;
  knownMicro: string;
  unknownMicro: string;
  reconciledMicro: string;
  unreconciledMicro: string;
  entryCount: number;
};

export type AnalyticsData = {
  currencyFilter: string | null;
  totals: AnalyticsTotal[];
  knownSources: { source: string; currency: string; amountMicro: string }[];
  reconciliation: {
    reconciledCount: number;
    unreconciledCount: number;
    state: "COMPLETE" | "PENDING" | "EMPTY";
  };
  truncated: boolean;
  generatedAt: string;
};

type Props = { id: string; initial: AnalyticsData };

const stateText: Record<AnalyticsData["reconciliation"]["state"], string> = {
  COMPLETE: "Every dispatched outcome is reconciled as sent.",
  PENDING: "Some dispatched outcomes are not yet reconciled.",
  EMPTY: "No dispatched outreach yet.",
};

export function AnalyticsWorkspace({ id, initial }: Props) {
  const [data, setData] = useState<AnalyticsData>(initial);
  const [filter, setFilter] = useState<string>(initial.currencyFilter ?? "");
  const [error, setError] = useState("");

  const currencies = Array.from(
    new Set([
      ...initial.totals.map((t) => t.currency),
      ...initial.knownSources.map((s) => s.currency),
    ]),
  ).sort();

  const query = filter ? `?currency=${encodeURIComponent(filter)}` : "";
  const csvHref = `/api/v1/workspaces/${id}/analytics/export.csv${query}`;

  async function applyFilter(value: string) {
    setFilter(value);
    setError("");
    const response = await fetch(
      `/api/v1/workspaces/${id}/analytics${value ? `?currency=${encodeURIComponent(value)}` : ""}`,
      { cache: "no-store", credentials: "same-origin" },
    );
    if (!response.ok) {
      setError("The analytics could not be refreshed. Try again.");
      return;
    }
    const body = (await response.json()) as { data: AnalyticsData };
    setData(body.data);
  }

  return (
    <div className="analytics-workspace">
      <div>
        <label htmlFor="currency-filter">Currency</label>
        <select
          id="currency-filter"
          value={filter}
          onChange={(e) => applyFilter(e.target.value)}
        >
          <option value="">All currencies</option>
          {currencies.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>{" "}
        <a href={csvHref} download>
          Download CSV
        </a>
      </div>

      {error && (
        <p role="alert" className="assistant-error">
          {error}
        </p>
      )}
      {data.truncated && (
        <p role="status">
          Only the most recent 5,000 dispatched drafts are included.
        </p>
      )}

      <section aria-labelledby="reconciliation-heading">
        <h2 id="reconciliation-heading">Reconciliation</h2>
        <p>
          <strong>{data.reconciliation.state}</strong>:{" "}
          {stateText[data.reconciliation.state]} Reconciled{" "}
          {data.reconciliation.reconciledCount}, unreconciled{" "}
          {data.reconciliation.unreconciledCount}.
        </p>
      </section>

      <section aria-labelledby="totals-heading">
        <h2 id="totals-heading">Totals by currency</h2>
        {data.totals.length === 0 ? (
          <p>No dispatched outreach to report.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <caption>Amounts in micro-units</caption>
              <thead>
                <tr>
                  <th scope="col">Currency</th>
                  <th scope="col">Known sources</th>
                  <th scope="col">Unknown source</th>
                  <th scope="col">Reconciled</th>
                  <th scope="col">Unreconciled</th>
                  <th scope="col">Entries</th>
                </tr>
              </thead>
              <tbody>
                {data.totals.map((t) => (
                  <tr key={t.currency}>
                    <th scope="row">{t.currency}</th>
                    <td>{t.knownMicro}</td>
                    <td>{t.unknownMicro}</td>
                    <td>{t.reconciledMicro}</td>
                    <td>{t.unreconciledMicro}</td>
                    <td>{t.entryCount}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="sources-heading">
        <h2 id="sources-heading">Known sources</h2>
        {data.knownSources.length === 0 ? (
          <p>No attributed sources yet.</p>
        ) : (
          <div className="table-scroll">
            <table>
              <caption>Attributed outreach cost by lead source</caption>
              <thead>
                <tr>
                  <th scope="col">Source</th>
                  <th scope="col">Currency</th>
                  <th scope="col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {data.knownSources.map((s) => (
                  <tr key={`${s.currency}-${s.source}`}>
                    <td>{s.source}</td>
                    <td>{s.currency}</td>
                    <td>{s.amountMicro}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
