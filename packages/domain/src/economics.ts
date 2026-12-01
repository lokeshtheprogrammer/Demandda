export type Money = { currency: string; micro: bigint | null };
export type Range = { min: Money; max: Money };
export type EconomicsInput = {
  quantity: bigint;
  revenue: Range;
  variableCost: Range;
  acquisitionCost: Range;
  fixedOrderCost: Money;
  targetMarginBps?: number;
};
const validBps = (value: number) =>
  Number.isInteger(value) && value >= 0 && value <= 10000;
function compatible(...money: Money[]) {
  const currencies = new Set(money.map((item) => item.currency));
  if (currencies.size !== 1) throw new RangeError("Currency mismatch");
  return money[0].currency;
}
function total(unit: Money, quantity: bigint, fixed?: Money): Money {
  const currency = compatible(unit, ...(fixed ? [fixed] : []));
  return {
    currency,
    micro:
      unit.micro === null || fixed?.micro === null
        ? null
        : unit.micro * quantity + (fixed?.micro ?? 0n),
  };
}
function subtract(a: Money, b: Money): Money {
  const currency = compatible(a, b);
  return {
    currency,
    micro: a.micro === null || b.micro === null ? null : a.micro - b.micro,
  };
}
export function calculateEconomics(input: EconomicsInput) {
  if (input.quantity < 0n) throw new RangeError("Quantity must be nonnegative");
  if (input.targetMarginBps !== undefined && !validBps(input.targetMarginBps))
    throw new RangeError("Invalid target margin basis points");
  const revenue = {
    min: total(input.revenue.min, input.quantity),
    max: total(input.revenue.max, input.quantity),
  };
  const variableCost = {
    min: total(input.variableCost.min, input.quantity, input.fixedOrderCost),
    max: total(input.variableCost.max, input.quantity, input.fixedOrderCost),
  };
  const acquisitionCost = {
    min: total(input.acquisitionCost.min, input.quantity),
    max: total(input.acquisitionCost.max, input.quantity),
  };
  compatible(
    revenue.min,
    revenue.max,
    variableCost.min,
    variableCost.max,
    acquisitionCost.min,
    acquisitionCost.max,
  );
  return {
    revenue,
    variableCost,
    acquisitionCost,
    contribution: {
      min: subtract(
        subtract(revenue.min, variableCost.max),
        acquisitionCost.max,
      ),
      max: subtract(
        subtract(revenue.max, variableCost.min),
        acquisitionCost.min,
      ),
    },
  };
}
export function meetsTargetMargin(
  revenue: Money,
  contribution: Money,
  targetMarginBps: number,
): boolean | null {
  if (!validBps(targetMarginBps))
    throw new RangeError("Invalid target margin basis points");
  compatible(revenue, contribution);
  if (
    revenue.micro === null ||
    contribution.micro === null ||
    revenue.micro <= 0n
  )
    return null;
  return contribution.micro * 10000n >= revenue.micro * BigInt(targetMarginBps);
}
