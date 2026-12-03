import assert from "node:assert/strict";
import test from "node:test";
import {
  csvCell,
  summarizeCommercial,
  toCsv,
} from "../dist/commercial-analytics.js";

test("known and unknown sources are reported separately in exact micro units", () => {
  const summary = summarizeCommercial([
    {
      amountMicro: 1000001n,
      currency: "usd",
      source: "referral",
      reconciled: true,
    },
    {
      amountMicro: 500n,
      currency: "USD",
      source: "referral",
      reconciled: false,
    },
    { amountMicro: 700n, currency: "USD", source: null, reconciled: true },
    { amountMicro: 9n, currency: "INR", source: "  ", reconciled: true },
  ]);
  const usd = summary.totals.find((t) => t.currency === "USD");
  assert.equal(usd.knownMicro, 1000501n);
  assert.equal(usd.unknownMicro, 700n);
  assert.equal(usd.reconciledMicro, 1000701n);
  assert.equal(usd.unreconciledMicro, 500n);
  assert.equal(usd.entryCount, 3);
  const inr = summary.totals.find((t) => t.currency === "INR");
  assert.equal(inr.knownMicro, 0n);
  assert.equal(inr.unknownMicro, 9n);
  assert.deepEqual(summary.knownSources, [
    { source: "referral", currency: "USD", amountMicro: 1000501n },
  ]);
});

test("currency filter keeps only the requested currency and reconciliation state is explicit", () => {
  const entries = [
    { amountMicro: 5n, currency: "EUR", source: "web", reconciled: true },
    { amountMicro: 6n, currency: "USD", source: "web", reconciled: true },
  ];
  const filtered = summarizeCommercial(entries, "eur");
  assert.equal(filtered.currencyFilter, "EUR");
  assert.deepEqual(
    filtered.totals.map((t) => t.currency),
    ["EUR"],
  );
  assert.equal(filtered.reconciliation.state, "COMPLETE");
  assert.equal(
    summarizeCommercial([{ ...entries[0], reconciled: false }]).reconciliation
      .state,
    "PENDING",
  );
  assert.equal(summarizeCommercial([]).reconciliation.state, "EMPTY");
});

test("CSV cells neutralise spreadsheet formulas and quote special characters", () => {
  assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
  assert.equal(csvCell("+1"), '"\'+1"');
  assert.equal(csvCell("-2"), '"\'-2"');
  assert.equal(csvCell("@sum"), '"\'@sum"');
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell("line\nbreak"), '"line\nbreak"');
  assert.equal(csvCell(12n), "12");
  assert.equal(csvCell(null), "");
  assert.equal(
    toCsv(["source", "amount"], [["=cmd", 3n]]),
    'source,amount\r\n"\'=cmd",3\r\n',
  );
});
