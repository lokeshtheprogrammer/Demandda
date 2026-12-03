import assert from "node:assert/strict";
import test from "node:test";
import {
  activeEconomicsAt,
  validateEconomicsTimeline,
  validateEconomicsVersion,
} from "../dist/business-economics.js";

const usd = (micro) => ({ currency: "USD", micro });

const version = (overrides = {}) => ({
  id: "v1",
  currency: "USD",
  unitCost: usd(1500000n),
  fixedCost: usd(0n),
  targetMarginBps: 2500,
  effectiveFrom: "2026-01-01T00:00:00Z",
  effectiveTo: null,
  ...overrides,
});

test("valid version passes and unknown costs are preserved", () => {
  assert.deepEqual(validateEconomicsVersion(version()), { ok: true });
  assert.deepEqual(
    validateEconomicsVersion(
      version({ unitCost: usd(null), targetMarginBps: null }),
    ),
    { ok: true },
  );
});

test("invalid currency, negative money, margin and window are rejected", () => {
  assert.equal(
    validateEconomicsVersion(version({ currency: "usd" })).code,
    "CURRENCY_INVALID",
  );
  assert.equal(
    validateEconomicsVersion(version({ unitCost: usd(-1n) })).code,
    "MONEY_NEGATIVE",
  );
  assert.equal(
    validateEconomicsVersion(
      version({ fixedCost: { currency: "EUR", micro: 1n } }),
    ).code,
    "MONEY_CURRENCY_MISMATCH",
  );
  assert.equal(
    validateEconomicsVersion(version({ targetMarginBps: 10001 })).code,
    "MARGIN_INVALID",
  );
  assert.equal(
    validateEconomicsVersion(version({ targetMarginBps: 12.5 })).code,
    "MARGIN_INVALID",
  );
  assert.equal(
    validateEconomicsVersion(version({ effectiveTo: "2025-12-31T00:00:00Z" }))
      .code,
    "WINDOW_INVALID",
  );
  assert.equal(
    validateEconomicsVersion(version({ effectiveFrom: "not-a-date" })).code,
    "WINDOW_INVALID",
  );
});

test("adjacent windows are allowed and overlapping windows are rejected", () => {
  const first = version({ id: "a", effectiveTo: "2026-07-01T00:00:00Z" });
  const adjacent = version({ id: "b", effectiveFrom: "2026-07-01T00:00:00Z" });
  assert.deepEqual(validateEconomicsTimeline([first, adjacent]), { ok: true });

  const overlapping = version({
    id: "c",
    effectiveFrom: "2026-06-01T00:00:00Z",
  });
  assert.deepEqual(validateEconomicsTimeline([first, overlapping]), {
    ok: false,
    code: "WINDOW_OVERLAP",
    versionId: "c",
  });
});

test("activeEconomicsAt honours half-open windows and returns null when none applies", () => {
  const first = version({ id: "a", effectiveTo: "2026-07-01T00:00:00Z" });
  const second = version({ id: "b", effectiveFrom: "2026-07-01T00:00:00Z" });
  assert.equal(
    activeEconomicsAt([first, second], "2026-06-30T23:59:59Z").id,
    "a",
  );
  assert.equal(
    activeEconomicsAt([first, second], "2026-07-01T00:00:00Z").id,
    "b",
  );
  assert.equal(activeEconomicsAt([first], "2026-07-01T00:00:00Z"), null);
  assert.equal(activeEconomicsAt([first, second], "garbage"), null);
});
