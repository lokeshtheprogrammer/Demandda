/**
 * Versioned business economics. Money is exact micro-units (10^-6) as bigint;
 * `null` means unknown and is preserved, never coerced to zero.
 * Effective windows are half-open: [effectiveFrom, effectiveTo).
 */
export type EconomicsMoney = { currency: string; micro: bigint | null };

export type BusinessEconomicsVersionInput = {
  id: string;
  currency: string;
  unitCost: EconomicsMoney;
  fixedCost: EconomicsMoney;
  targetMarginBps: number | null;
  effectiveFrom: string;
  effectiveTo: string | null;
};

export type EconomicsValidationCode =
  | "CURRENCY_INVALID"
  | "MONEY_NEGATIVE"
  | "MONEY_CURRENCY_MISMATCH"
  | "MARGIN_INVALID"
  | "WINDOW_INVALID"
  | "WINDOW_OVERLAP";

export type EconomicsValidation =
  | { ok: true }
  | { ok: false; code: EconomicsValidationCode; versionId: string };

const CURRENCY = /^[A-Z]{3}$/;

function epochMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function validMoney(
  money: EconomicsMoney,
  currency: string,
): EconomicsValidationCode | null {
  if (money.currency !== currency) return "MONEY_CURRENCY_MISMATCH";
  if (money.micro !== null && money.micro < 0n) return "MONEY_NEGATIVE";
  return null;
}

/** Validates one economics version in isolation. */
export function validateEconomicsVersion(
  version: BusinessEconomicsVersionInput,
): EconomicsValidation {
  const fail = (code: EconomicsValidationCode): EconomicsValidation => ({
    ok: false,
    code,
    versionId: version.id,
  });
  if (!CURRENCY.test(version.currency)) return fail("CURRENCY_INVALID");
  for (const money of [version.unitCost, version.fixedCost]) {
    const code = validMoney(money, version.currency);
    if (code) return fail(code);
  }
  if (
    version.targetMarginBps !== null &&
    (!Number.isInteger(version.targetMarginBps) ||
      version.targetMarginBps < 0 ||
      version.targetMarginBps > 10000)
  )
    return fail("MARGIN_INVALID");
  const from = epochMs(version.effectiveFrom);
  if (from === null) return fail("WINDOW_INVALID");
  if (version.effectiveTo !== null) {
    const to = epochMs(version.effectiveTo);
    if (to === null || to <= from) return fail("WINDOW_INVALID");
  }
  return { ok: true };
}

function window(version: BusinessEconomicsVersionInput) {
  const from = epochMs(version.effectiveFrom) as number;
  const to =
    version.effectiveTo === null
      ? Number.POSITIVE_INFINITY
      : (epochMs(version.effectiveTo) as number);
  return { from, to };
}

/**
 * Checks a set of versions for one business: each must be valid and no two
 * may cover the same instant. Returns the first failure in input order.
 */
export function validateEconomicsTimeline(
  versions: BusinessEconomicsVersionInput[],
): EconomicsValidation {
  for (const version of versions) {
    const result = validateEconomicsVersion(version);
    if (!result.ok) return result;
  }
  for (let i = 0; i < versions.length; i += 1) {
    for (let j = i + 1; j < versions.length; j += 1) {
      const a = window(versions[i]);
      const b = window(versions[j]);
      if (a.from < b.to && b.from < a.to)
        return { ok: false, code: "WINDOW_OVERLAP", versionId: versions[j].id };
    }
  }
  return { ok: true };
}

/**
 * Returns the version whose half-open window covers `at`, or null when no
 * version applies. Callers must treat null as unknown economics, not zero.
 */
export function activeEconomicsAt<T extends BusinessEconomicsVersionInput>(
  versions: T[],
  at: string,
): T | null {
  const instant = epochMs(at);
  if (instant === null) return null;
  for (const version of versions) {
    const { from, to } = window(version);
    if (from <= instant && instant < to) return version;
  }
  return null;
}
