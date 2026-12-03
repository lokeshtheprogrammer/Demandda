// Outbound fetch safety (T-13). Every URL the platform fetches on a tenant's
// behalf must pass assessUrl before resolution and assessResolution for every
// resolved address, and every redirect hop must be assessed again. The checks
// are deterministic and do no I/O, so callers own resolution and pinning.

export type UrlRejection =
  | "INVALID_URL"
  | "UNSUPPORTED_SCHEME"
  | "CREDENTIALS_IN_URL"
  | "UNSAFE_PORT"
  | "BLOCKED_HOSTNAME"
  | "BLOCKED_ADDRESS";

export type UrlAssessment =
  | {
      ok: true;
      href: string;
      hostname: string;
      port: number;
      /** Set when the host is an IP literal; it has already passed assessAddress. */
      literalAddress: string | null;
    }
  | { ok: false; reason: UrlRejection; detail?: string };

export type AddressAssessment =
  | { ok: true; family: 4 | 6 }
  | {
      ok: false;
      reason: "BLOCKED_ADDRESS" | "INVALID_ADDRESS";
      range: string;
    };

export const defaultAllowedPorts: readonly number[] = [80, 443];

// Special-purpose IPv4 ranges (IANA registry plus cloud metadata). Anything in
// these ranges is never fetched, whatever the hostname claims.
const blockedV4: ReadonlyArray<[string, number, string]> = [
  ["0.0.0.0", 8, "this-network"],
  ["10.0.0.0", 8, "private"],
  ["100.64.0.0", 10, "shared-address-space"],
  ["127.0.0.0", 8, "loopback"],
  ["169.254.0.0", 16, "link-local-metadata"],
  ["172.16.0.0", 12, "private"],
  ["192.0.0.0", 24, "ietf-protocol"],
  ["192.0.2.0", 24, "documentation"],
  ["192.88.99.0", 24, "6to4-relay"],
  ["192.168.0.0", 16, "private"],
  ["198.18.0.0", 15, "benchmarking"],
  ["198.51.100.0", 24, "documentation"],
  ["203.0.113.0", 24, "documentation"],
  ["224.0.0.0", 4, "multicast"],
  ["240.0.0.0", 4, "reserved"],
];

function parseV4(text: string): number | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value;
}

function v4Blocked(value: number): string | null {
  for (const [base, bits, label] of blockedV4) {
    const start = parseV4(base) as number;
    if (value >= start && value < start + 2 ** (32 - bits)) return label;
  }
  return null;
}

/** Expands an IPv6 literal to eight 16-bit groups, or null when malformed. */
function parseV6(text: string): number[] | null {
  if (text.includes("%")) return null; // zone identifiers are never fetched
  let rest = text;
  let tail: number[] = [];
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(rest);
  if (dotted) {
    const v4 = parseV4(dotted[2]);
    if (v4 === null) return null;
    tail = [Math.floor(v4 / 65536), v4 % 65536];
    rest = dotted[1].endsWith("::") ? dotted[1] : dotted[1].slice(0, -1);
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const read = (part: string): number[] | null => {
    if (part === "") return [];
    const groups: number[] = [];
    for (const group of part.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const left = read(halves[0]);
  const right = halves.length === 2 ? read(halves[1]) : [];
  if (!left || !right) return null;
  const count = left.length + right.length + tail.length;
  if (halves.length === 1) return count === 8 ? [...left, ...tail] : null;
  if (count > 7) return null;
  return [...left, ...new Array<number>(8 - count).fill(0), ...right, ...tail];
}

function v6Blocked(groups: number[]): string | null {
  const [a, b] = groups;
  const zeroUntil = (n: number) => groups.slice(0, n).every((g) => g === 0);
  const embedded = groups[6] * 65536 + groups[7];
  if (groups.every((g) => g === 0)) return "unspecified";
  if (zeroUntil(7) && groups[7] === 1) return "loopback";
  // IPv4-mapped (::ffff:a.b.c.d) addresses are judged by the embedded address.
  if (zeroUntil(5) && groups[5] === 0xffff) return v4Blocked(embedded);
  if (zeroUntil(6)) return "ipv4-compatible";
  // The NAT64 well-known prefix 64:ff9b::/96 also embeds an IPv4 address.
  if (a === 0x64 && b === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const inner = v4Blocked(embedded);
    return inner ? "nat64-" + inner : null;
  }
  if (a === 0x64 && b === 0xff9b && groups[2] === 1) return "nat64-local";
  if (a === 0x2002) return "6to4";
  if (a === 0x2001 && b === 0x0db8) return "documentation";
  if (a === 0x2001 && b < 0x0200) return "ietf-protocol";
  if ((a & 0xfe00) === 0xfc00) return "unique-local";
  if ((a & 0xffc0) === 0xfe80) return "link-local";
  if ((a & 0xffc0) === 0xfec0) return "site-local";
  if ((a & 0xff00) === 0xff00) return "multicast";
  if (a === 0x0100 && zeroUntil(4)) return "discard-only";
  return null;
}

/** Judges one resolved or literal address. Only public unicast passes. */
export function assessAddress(address: string): AddressAssessment {
  const text = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  const v4 = parseV4(text);
  if (v4 !== null) {
    const range = v4Blocked(v4);
    return range
      ? { ok: false, reason: "BLOCKED_ADDRESS", range }
      : { ok: true, family: 4 };
  }
  const v6 = parseV6(text);
  if (v6 !== null) {
    const range = v6Blocked(v6);
    return range
      ? { ok: false, reason: "BLOCKED_ADDRESS", range }
      : { ok: true, family: 6 };
  }
  return { ok: false, reason: "INVALID_ADDRESS", range: "unparseable" };
}

const blockedSuffixes = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".intranet",
];

/**
 * Judges a URL before any DNS lookup. WHATWG URL parsing normalises decimal,
 * octal and hexadecimal IPv4 spellings (http://2130706433/ is 127.0.0.1), so
 * literal hosts are judged by the address they actually denote.
 */
export function assessUrl(
  raw: string,
  allowedPorts: readonly number[] = defaultAllowedPorts,
): UrlAssessment {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048)
    return { ok: false, reason: "INVALID_URL" };
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, reason: "INVALID_URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    return { ok: false, reason: "UNSUPPORTED_SCHEME", detail: url.protocol };
  if (url.username || url.password)
    return { ok: false, reason: "CREDENTIALS_IN_URL" };
  const port = url.port
    ? Number(url.port)
    : url.protocol === "https:"
      ? 443
      : 80;
  if (!allowedPorts.includes(port))
    return { ok: false, reason: "UNSAFE_PORT", detail: String(port) };

  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const literal = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (parseV4(literal) !== null || literal.includes(":")) {
    const judged = assessAddress(literal);
    if (!judged.ok)
      return { ok: false, reason: "BLOCKED_ADDRESS", detail: judged.range };
    return {
      ok: true,
      href: url.href,
      hostname: literal,
      port,
      literalAddress: literal,
    };
  }
  if (
    hostname === "" ||
    hostname === "localhost" ||
    !hostname.includes(".") ||
    blockedSuffixes.some((suffix) => hostname.endsWith(suffix))
  )
    return { ok: false, reason: "BLOCKED_HOSTNAME", detail: hostname };
  return { ok: true, href: url.href, hostname, port, literalAddress: null };
}

/**
 * Every address a name resolves to must be public. A mixed answer (one public,
 * one private) is rejected, because a client may connect to either one.
 */
export function assessResolution(
  addresses: readonly string[],
): AddressAssessment {
  if (addresses.length === 0)
    return { ok: false, reason: "INVALID_ADDRESS", range: "no-addresses" };
  let family: 4 | 6 = 4;
  for (const address of addresses) {
    const judged = assessAddress(address);
    if (!judged.ok) return judged;
    family = judged.family;
  }
  return { ok: true, family };
}
