import assert from "node:assert/strict";
import test from "node:test";
import { calculateEconomics, meetsTargetMargin } from "../dist/economics.js";
test("economics uses exact micro units and preserves unknowns", () => {
  const usd = (micro) => ({ currency: "USD", micro });
  const result = calculateEconomics({
    quantity: 2n,
    revenue: { min: usd(1000001n), max: usd(2000002n) },
    variableCost: { min: usd(600000n), max: usd(700000n) },
    acquisitionCost: { min: usd(1n), max: usd(2n) },
    fixedOrderCost: usd(3n),
  });
  assert.equal(result.contribution.min.micro, 599995n);
  assert.equal(result.contribution.max.micro, 2799999n);
  assert.equal(
    calculateEconomics({
      quantity: 1n,
      revenue: { min: usd(null), max: usd(null) },
      variableCost: { min: usd(1n), max: usd(1n) },
      acquisitionCost: { min: usd(0n), max: usd(0n) },
      fixedOrderCost: usd(0n),
    }).contribution.min.micro,
    null,
  );
  assert.equal(meetsTargetMargin(usd(100n), usd(-1n), 0), false);
  assert.throws(() =>
    calculateEconomics({
      quantity: 1n,
      revenue: { min: usd(1n), max: usd(1n) },
      variableCost: {
        min: { currency: "INR", micro: 1n },
        max: { currency: "INR", micro: 1n },
      },
      acquisitionCost: { min: usd(0n), max: usd(0n) },
      fixedOrderCost: usd(0n),
    }),
  );
  assert.throws(() => meetsTargetMargin(usd(1n), usd(1n), 10001));
});
