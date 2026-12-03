// Commercial analytics for the pilot. Pure functions only: no I/O, no clock.
// Known sources (a named, attributed source) and unknown sources (missing or
// unattributed) are reported separately so unattributed revenue is never folded
// into a channel total. Amounts are integer micro-units; no floating point.

export type CommercialEntry = {
  amountMicro: bigint;
  currency: string;
  source: string | null;
  reconciled: boolean;
};

export type CurrencyTotals = {
  currency: string;
  knownMicro: bigint;
  unknownMicro: bigint;
  reconciledMicro: bigint;
  unreconciledMicro: bigint;
  entryCount: number;
};

export type CommercialSummary = {
  currencyFilter: string | null;
  totals: CurrencyTotals[];
  knownSources: { source: string; currency: string; amountMicro: bigint }[];
  reconciliation: {
    reconciledCount: number;
    unreconciledCount: number;
    state: "COMPLETE" | "PENDING" | "EMPTY";
  };
};

export function summarizeCommercial(
  entries: readonly CommercialEntry[],
  currencyFilter?: string,
): CommercialSummary {
  const filter = currencyFilter ? currencyFilter.toUpperCase() : null;
  const byCurrency = new Map<string, CurrencyTotals>();
  const bySource = new Map<
    string,
    { source: string; currency: string; amountMicro: bigint }
  >();
  let reconciledCount = 0;
  let unreconciledCount = 0;

  for (const entry of entries) {
    const currency = entry.currency.toUpperCase();
    if (filter !== null && currency !== filter) continue;
    const current = byCurrency.get(currency) ?? {
      currency,
      knownMicro: 0n,
      unknownMicro: 0n,
      reconciledMicro: 0n,
      unreconciledMicro: 0n,
      entryCount: 0,
    };
    const source = entry.source?.trim() ?? "";
    if (source !== "") {
      current.knownMicro += entry.amountMicro;
      const key = `${currency}\u0000${source}`;
      const row = bySource.get(key) ?? { source, currency, amountMicro: 0n };
      row.amountMicro += entry.amountMicro;
      bySource.set(key, row);
    } else {
      current.unknownMicro += entry.amountMicro;
    }
    if (entry.reconciled) {
      current.reconciledMicro += entry.amountMicro;
      reconciledCount += 1;
    } else {
      current.unreconciledMicro += entry.amountMicro;
      unreconciledCount += 1;
    }
    current.entryCount += 1;
    byCurrency.set(currency, current);
  }

  const total = reconciledCount + unreconciledCount;
  let state: "COMPLETE" | "PENDING" | "EMPTY" = "COMPLETE";
  if (total === 0) state = "EMPTY";
  else if (unreconciledCount > 0) state = "PENDING";

  return {
    currencyFilter: filter,
    totals: [...byCurrency.values()].sort((a, b) =>
      a.currency.localeCompare(b.currency),
    ),
    knownSources: [...bySource.values()].sort(
      (a, b) =>
        a.currency.localeCompare(b.currency) ||
        a.source.localeCompare(b.source),
    ),
    reconciliation: { reconciledCount, unreconciledCount, state },
  };
}

// Spreadsheet applications evaluate cells that start with these characters as
// formulas (CSV injection). Such cells are prefixed with an apostrophe.
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(
  value: string | number | bigint | boolean | null,
): string {
  if (value === null) return "";
  let text = typeof value === "string" ? value : String(value);
  if (FORMULA_START.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text) || text.startsWith("'")) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export function toCsv(
  header: readonly string[],
  rows: readonly (readonly (string | number | bigint | boolean | null)[])[],
): string {
  const lines = [header.map((cell) => csvCell(cell)).join(",")];
  for (const row of rows) lines.push(row.map(csvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}
