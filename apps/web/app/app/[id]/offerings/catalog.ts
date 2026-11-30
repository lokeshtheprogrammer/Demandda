export type Offering = {
  version: string;
  id: string;
  sku: string;
  name: string;
  description: string | null;
  category: string;
  unitCode: string;
  currency: string;
  priceMinMicro: string | null;
  priceMaxMicro: string | null;
  minOrder: string | null;
};

export function majorUnits(amount: string) {
  const digits = amount.padStart(7, "0");
  const fraction = digits.slice(-6).replace(/0+$/, "");
  return digits.slice(0, -6) + (fraction ? "." + fraction : "");
}
