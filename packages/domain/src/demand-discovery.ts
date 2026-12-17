import { createHash } from "node:crypto";
import {
  assessOpportunity,
  commercialFit,
  freshnessScore,
  type ScoreInputs,
} from "./opportunity-scoring.js";

/**
 * Automatic demand discovery: pure parsing, normalisation, classification and
 * Business Twin matching. Connectors (in the worker) fetch bytes; everything
 * that decides what is stored lives here so it is deterministic and testable.
 *
 * Only structured metadata is kept: a source URL, a title, a short scrubbed
 * excerpt (never the full article), dates, and the classification evidence.
 */

export type SourceCategory =
  | "NEWS"
  | "GOVERNMENT_OPEN_DATA"
  | "PUBLIC_PROCUREMENT"
  | "INDUSTRY_REPORT"
  | "COMPANY_ANNOUNCEMENT"
  | "CRM_IMPORT"
  | "SEARCH_API"
  | "MARKET_INTELLIGENCE";

export const sourceCategories: readonly SourceCategory[] = [
  "NEWS",
  "GOVERNMENT_OPEN_DATA",
  "PUBLIC_PROCUREMENT",
  "INDUSTRY_REPORT",
  "COMPANY_ANNOUNCEMENT",
  "CRM_IMPORT",
  "SEARCH_API",
  "MARKET_INTELLIGENCE",
];

/** An item as a connector found it, before normalisation. */
export type RawItem = {
  externalId?: string;
  url: string;
  title: string;
  summary: string;
  publishedAt?: string | null;
};

/** What may be stored about a discovered item. */
export type SignalCandidate = {
  externalId?: string;
  url: string;
  title: string;
  excerpt: string;
  publishedAt: string | null;
};

export const TITLE_MAX = 200;
export const EXCERPT_MAX = 500;
const EVIDENCE_TEXT_MAX = 200;
const DAY_MS = 86_400_000;

// --- XML feeds (RSS 2.0 and Atom) ------------------------------------------

const entityMap: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

export function decodeEntities(text: string): string {
  return text.replace(
    /&(#x[0-9a-f]+|#[0-9]+|lt|gt|amp|quot|apos);/gi,
    (whole, code: string) => {
      const lower = code.toLowerCase();
      if (lower.startsWith("#x")) {
        const value = Number.parseInt(lower.slice(2), 16);
        return Number.isFinite(value) && value <= 0x10ffff
          ? String.fromCodePoint(value)
          : whole;
      }
      if (lower.startsWith("#")) {
        const value = Number.parseInt(lower.slice(1), 10);
        return Number.isFinite(value) && value <= 0x10ffff
          ? String.fromCodePoint(value)
          : whole;
      }
      return entityMap[lower] ?? whole;
    },
  );
}

function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function elementText(block: string, name: string): string | null {
  const pattern = new RegExp(
    `<${escapeRegExp(name)}\\b[^>]*>([\\s\\S]*?)</${escapeRegExp(name)}>`,
    "i",
  );
  const found = pattern.exec(block);
  if (!found) return null;
  const inner = found[1].trim();
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(inner);
  return cdata ? cdata[1] : decodeEntities(inner);
}

function attribute(tag: string, name: string): string | null {
  const found = new RegExp(
    `\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)')`,
    "i",
  ).exec(tag);
  return found ? decodeEntities(found[2] ?? found[3] ?? "") : null;
}

function atomLink(block: string): string | null {
  const links = block.match(/<link\b[^>]*\/?>/gi) ?? [];
  let fallback: string | null = null;
  for (const tag of links) {
    const href = attribute(tag, "href");
    if (!href) continue;
    const rel = attribute(tag, "rel");
    if (rel === null || rel === "alternate") return href;
    fallback ??= href;
  }
  return fallback;
}

export function parseDate(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  let text = value.trim();
  // A bare local timestamp (common in open-data APIs) is treated as UTC.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text))
    text += "Z";
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function withId<T extends RawItem>(item: T, externalId: string | null): T {
  return externalId ? { ...item, externalId } : item;
}

/** Items from an RSS 2.0 or Atom document. Malformed input yields []. */
export function parseFeed(xml: string): RawItem[] {
  if (typeof xml !== "string" || xml.length === 0) return [];
  const items: RawItem[] = [];
  for (const found of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const block = found[1];
    const url = elementText(block, "link");
    const title = elementText(block, "title");
    if (!url || !title) continue;
    const summary =
      elementText(block, "description") ??
      elementText(block, "content:encoded") ??
      "";
    items.push(
      withId(
        {
          url: url.trim(),
          title: title.trim(),
          summary,
          publishedAt: parseDate(
            elementText(block, "pubDate") ?? elementText(block, "dc:date"),
          ),
        },
        elementText(block, "guid"),
      ),
    );
  }
  for (const found of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const block = found[1];
    const url = atomLink(block);
    const title = elementText(block, "title");
    if (!url || !title) continue;
    items.push(
      withId(
        {
          url: url.trim(),
          title: title.trim(),
          summary:
            elementText(block, "summary") ??
            elementText(block, "content") ??
            "",
          publishedAt: parseDate(
            elementText(block, "published") ?? elementText(block, "updated"),
          ),
        },
        elementText(block, "id"),
      ),
    );
  }
  return items;
}

// --- JSON APIs ---------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/** CKAN `package_search` results (most government open-data portals). */
export function parseCkan(json: unknown, baseUrl: string): RawItem[] {
  if (!isRecord(json) || json.success !== true || !isRecord(json.result)) {
    return [];
  }
  const results = json.result.results;
  if (!Array.isArray(results)) return [];
  const base = baseUrl.replace(/\/+$/, "");
  const items: RawItem[] = [];
  for (const entry of results) {
    if (!isRecord(entry)) continue;
    const name = str(entry.name);
    const title = str(entry.title) ?? name;
    if (!name || !title) continue;
    items.push(
      withId(
        {
          url: `${base}/dataset/${encodeURIComponent(name)}`,
          title,
          summary: str(entry.notes) ?? "",
          publishedAt: parseDate(
            entry.metadata_modified ?? entry.metadata_created,
          ),
        },
        str(entry.id),
      ),
    );
  }
  return items;
}

/** Open Contracting Data Standard releases (public procurement portals). */
export function parseOcds(json: unknown, endpoint: string): RawItem[] {
  if (!isRecord(json) || !Array.isArray(json.releases)) return [];
  const items: RawItem[] = [];
  for (const release of json.releases) {
    if (!isRecord(release) || !isRecord(release.tender)) continue;
    const tender = release.tender;
    const title = str(tender.title);
    const ocid = str(release.ocid);
    if (!title || !ocid) continue;
    const documents = Array.isArray(tender.documents) ? tender.documents : [];
    const documentUrl = documents
      .map((doc) => (isRecord(doc) ? str(doc.url) : null))
      .find((url): url is string => url !== null);
    const buyer = isRecord(release.buyer) ? str(release.buyer.name) : null;
    const value = isRecord(tender.value)
      ? [tender.value.amount, tender.value.currency]
          .filter((part) => part !== undefined && part !== null)
          .join(" ")
      : "";
    const tenderPeriod = isRecord(tender.tenderPeriod)
      ? tender.tenderPeriod
      : {};
    items.push({
      externalId: ocid,
      url: documentUrl ?? `${endpoint}#${encodeURIComponent(ocid)}`,
      title,
      summary: [
        buyer && `Buyer: ${buyer}`,
        str(tender.description),
        value && `Value: ${value}`,
      ]
        .filter(Boolean)
        .join(" — "),
      publishedAt: parseDate(release.date ?? tenderPeriod.startDate),
    });
  }
  return items;
}

export type FieldMap = {
  itemsPath?: string;
  title: string;
  url: string;
  summary?: string;
  publishedAt?: string;
  id?: string;
};

function getPath(value: unknown, path: string | undefined): unknown {
  if (!path) return value;
  let current: unknown = value;
  for (const key of path.split(".")) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

/** A search API or licensed provider's JSON, mapped by configured field names. */
export function parseMappedJson(json: unknown, map: FieldMap): RawItem[] {
  const list = getPath(json, map.itemsPath);
  if (!Array.isArray(list)) return [];
  const items: RawItem[] = [];
  for (const entry of list) {
    const title = str(getPath(entry, map.title));
    const url = str(getPath(entry, map.url));
    if (!title || !url) continue;
    const id = map.id ? getPath(entry, map.id) : undefined;
    items.push(
      withId(
        {
          url,
          title,
          summary: map.summary ? (str(getPath(entry, map.summary)) ?? "") : "",
          publishedAt: map.publishedAt
            ? parseDate(getPath(entry, map.publishedAt))
            : null,
        },
        typeof id === "string" || typeof id === "number" ? String(id) : null,
      ),
    );
  }
  return items;
}

// --- CSV (authorised CRM exports and imports) --------------------------------

/** RFC 4180 CSV. Blank lines are skipped. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const endRow = () => {
    row.push(field);
    field = "";
    if (!(row.length === 1 && row[0] === "")) rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const char = text[i];
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += char;
      }
      i += 1;
      continue;
    }
    if (char === '"' && field === "") {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      endRow();
      if (char === "\r" && text[i + 1] === "\n") i += 1;
    } else {
      field += char;
    }
    i += 1;
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

export type CsvMap = {
  title: string;
  url: string;
  summary?: string;
  publishedAt?: string;
  id?: string;
};

/** Maps a parsed CSV (header row first) to raw items by column name. */
export function rowsToItems(rows: string[][], map: CsvMap): RawItem[] {
  if (rows.length === 0) return [];
  const header = rows[0].map((cell) => cell.trim().toLowerCase());
  const column = (name: string | undefined, required: boolean) => {
    if (!name) return -1;
    const index = header.indexOf(name.trim().toLowerCase());
    if (index < 0 && required)
      throw new Error(`CSV column "${name}" not found`);
    return index;
  };
  const titleAt = column(map.title, true);
  const urlAt = column(map.url, true);
  const summaryAt = column(map.summary, false);
  const dateAt = column(map.publishedAt, false);
  const idAt = column(map.id, false);
  return rows.slice(1).map((cells) =>
    withId(
      {
        url: (cells[urlAt] ?? "").trim(),
        title: (cells[titleAt] ?? "").trim(),
        summary: summaryAt >= 0 ? (cells[summaryAt] ?? "") : "",
        publishedAt: dateAt >= 0 ? parseDate(cells[dateAt]) : null,
      },
      idAt >= 0 ? str(cells[idAt]) : null,
    ),
  );
}

// --- Normalisation ------------------------------------------------------------

const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_CANDIDATE = /\+?\(?\d[\d\s().-]{6,18}\d/g;

/** Removes email addresses and phone numbers; keeps dates and amounts. */
export function scrubPersonalData(text: string): string {
  return text
    .replace(EMAIL, "[email removed]")
    .replace(PHONE_CANDIDATE, (match) => {
      const digits = match.replace(/\D/g, "").length;
      if (digits < 9 || digits > 15) return match;
      if (/^\d{4}-\d{2}-\d{2}$/.test(match.trim())) return match;
      return "[phone removed]";
    });
}

function plainText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]*>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function truncateWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd() + "…";
}

/** A storable candidate, or null when the item has no usable title or a non-web URL. */
export function toCandidate(raw: RawItem, now: Date): SignalCandidate | null {
  let url: URL;
  try {
    url = new URL(raw.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.href.length > 2048) return null;
  const title = truncateWords(plainText(raw.title ?? ""), TITLE_MAX);
  if (title.length === 0) return null;
  const excerpt = truncateWords(
    scrubPersonalData(plainText(raw.summary ?? "")),
    EXCERPT_MAX,
  );
  const published = parseDate(raw.publishedAt ?? null);
  const publishedAt =
    published && Date.parse(published) <= now.getTime() + DAY_MS
      ? published
      : null;
  const candidate: SignalCandidate = {
    url: url.href,
    title: scrubPersonalData(title),
    excerpt,
    publishedAt,
  };
  const externalId = raw.externalId?.trim().slice(0, 256);
  return externalId ? { ...candidate, externalId } : candidate;
}

export function dedupeKey(
  sourceId: string,
  item: { externalId?: string; url: string },
): string {
  const identity = item.externalId
    ? `id:${item.externalId}`
    : `url:${item.url}`;
  return createHash("sha256").update(`${sourceId}\n${identity}`).digest("hex");
}

// --- Classification -----------------------------------------------------------

export type DemandCategory =
  | "TENDER"
  | "REGULATORY"
  | "EXPANSION"
  | "FUNDING"
  | "PARTNERSHIP"
  | "HIRING"
  | "DEMAND_TREND"
  | "GENERAL";

const categoryTerms: [Exclude<DemandCategory, "GENERAL">, string[]][] = [
  [
    "TENDER",
    [
      "tender",
      "tenders",
      "rfp",
      "rfq",
      "request for proposal",
      "procurement",
      "bid",
      "bids",
      "invitation to bid",
      "expression of interest",
    ],
  ],
  [
    "REGULATORY",
    [
      "regulation",
      "regulations",
      "compliance",
      "deadline",
      "mandate",
      "mandatory",
      "notified",
      "amendment",
      "circular",
    ],
  ],
  [
    "EXPANSION",
    [
      "expansion",
      "expands",
      "expanding",
      "opening",
      "opens",
      "launch",
      "launches",
      "new office",
      "new plant",
    ],
  ],
  [
    "FUNDING",
    [
      "funding",
      "raised",
      "raises",
      "investment",
      "series a",
      "series b",
      "grant",
    ],
  ],
  [
    "PARTNERSHIP",
    [
      "partnership",
      "partners with",
      "alliance",
      "collaboration",
      "joint venture",
    ],
  ],
  ["HIRING", ["hiring", "recruiting", "recruitment", "vacancies"]],
  [
    "DEMAND_TREND",
    ["demand", "shortage", "surge", "rising", "growth", "backlog"],
  ],
];

const industryTerms: [string, string[]][] = [
  [
    "FINANCE_TAX",
    [
      "tax",
      "taxes",
      "taxation",
      "gst",
      "income tax",
      "audit",
      "accounting",
      "nri",
      "capital gains",
      "filing",
      "returns",
      "compliance",
    ],
  ],
  [
    "HOSPITALITY",
    [
      "hotel",
      "hotels",
      "resort",
      "resorts",
      "restaurant",
      "hospitality",
      "lobby",
    ],
  ],
  [
    "HEALTHCARE",
    [
      "hospital",
      "hospitals",
      "clinic",
      "healthcare",
      "pharma",
      "pharmaceutical",
      "medical",
    ],
  ],
  [
    "CONSTRUCTION",
    [
      "construction",
      "infrastructure",
      "builder",
      "builders",
      "cement",
      "contractor",
    ],
  ],
  [
    "TECHNOLOGY",
    [
      "software",
      "saas",
      "cloud",
      "it services",
      "digital",
      "cybersecurity",
      "data centre",
      "data center",
    ],
  ],
  [
    "EDUCATION",
    ["school", "schools", "university", "college", "education", "edtech"],
  ],
  [
    "MANUFACTURING",
    ["manufacturing", "factory", "plant", "industrial", "production"],
  ],
  [
    "RETAIL",
    ["retail", "store", "stores", "ecommerce", "e-commerce", "consumer"],
  ],
  [
    "LOGISTICS",
    ["logistics", "warehouse", "shipping", "freight", "supply chain"],
  ],
  ["ENERGY", ["energy", "solar", "power", "renewable", "electricity"]],
  ["AGRICULTURE", ["agriculture", "farm", "farmers", "crop", "agritech"]],
  [
    "REAL_ESTATE",
    ["real estate", "property", "housing", "apartments", "commercial space"],
  ],
];

const geographyTerms: [string, string[]][] = [
  ["AE", ["uae", "united arab emirates", "dubai", "abu dhabi", "sharjah"]],
  ["AU", ["australia", "sydney", "melbourne"]],
  ["CA", ["canada", "toronto", "vancouver"]],
  ["DE", ["germany", "berlin", "munich"]],
  ["GB", ["united kingdom", "uk", "england", "london", "scotland"]],
  [
    "IN",
    [
      "india",
      "mumbai",
      "delhi",
      "new delhi",
      "bengaluru",
      "bangalore",
      "chennai",
      "hyderabad",
      "kolkata",
      "pune",
      "ahmedabad",
      "kerala",
      "gujarat",
      "maharashtra",
      "karnataka",
      "tamil nadu",
    ],
  ],
  ["QA", ["qatar", "doha"]],
  ["SA", ["saudi arabia", "saudi", "riyadh", "jeddah"]],
  ["SG", ["singapore"]],
  [
    "US",
    [
      "united states",
      "usa",
      "u.s.",
      "new york",
      "california",
      "texas",
      "new jersey",
    ],
  ],
];

const sourceTrust: Record<SourceCategory, number> = {
  PUBLIC_PROCUREMENT: 0.9,
  CRM_IMPORT: 0.85,
  GOVERNMENT_OPEN_DATA: 0.8,
  COMPANY_ANNOUNCEMENT: 0.75,
  INDUSTRY_REPORT: 0.7,
  MARKET_INTELLIGENCE: 0.7,
  NEWS: 0.6,
  SEARCH_API: 0.5,
};

const sourceLabels: Record<SourceCategory, string> = {
  PUBLIC_PROCUREMENT: "public procurement source",
  CRM_IMPORT: "authorised CRM import",
  GOVERNMENT_OPEN_DATA: "government open-data portal",
  COMPANY_ANNOUNCEMENT: "official company announcement",
  INDUSTRY_REPORT: "public industry report",
  MARKET_INTELLIGENCE: "licensed market-intelligence provider",
  NEWS: "public news feed",
  SEARCH_API: "search API",
};

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "will",
  "are",
  "was",
  "were",
  "has",
  "have",
  "its",
  "our",
  "your",
  "their",
  "new",
  "all",
  "per",
  "via",
  "not",
  "but",
  "you",
  "can",
  "more",
  "than",
  "about",
]);

function matchedTerms(text: string, terms: string[]): string[] {
  return terms.filter((term) =>
    new RegExp(`(^|[^a-z0-9])${escapeRegExp(term)}($|[^a-z0-9])`).test(text),
  );
}

function terms3(text: string): Set<string> {
  return new Set(
    (text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter(
      (word) => !STOPWORDS.has(word),
    ),
  );
}

export type TwinTarget = {
  kind: "OFFERING" | "CAPABILITY";
  id: string;
  name: string;
  category: string;
  description: string;
  isActive: boolean;
  evidenceCount: number;
};

export type TwinVocabulary = {
  targets: TwinTarget[];
  scoring: { evidenceBps: number; freshnessBps: number; commercialBps: number };
};

export type Evidence = {
  kind:
    | "CATEGORY_KEYWORD"
    | "INDUSTRY_KEYWORD"
    | "GEOGRAPHY"
    | "TWIN_TERMS"
    | "SOURCE";
  text: string;
};

export type Classification = {
  industry: string | null;
  geography: string[];
  demandCategory: DemandCategory;
  confidenceBps: number;
  evidence: Evidence[];
};

function evidenceText(prefix: string, words: string[]): string {
  return truncateWords(
    `${prefix}${words.slice(0, 8).join(", ")}`,
    EVIDENCE_TEXT_MAX,
  );
}

export function classifySignal(
  candidate: SignalCandidate,
  vocabulary: TwinVocabulary,
  source: SourceCategory,
  now: Date,
): Classification {
  const text = `${candidate.title} ${candidate.excerpt}`.toLowerCase();
  const evidence: Evidence[] = [];

  let demandCategory: DemandCategory = "GENERAL";
  for (const [category, words] of categoryTerms) {
    const hits = matchedTerms(text, words);
    if (hits.length > 0) {
      demandCategory = category;
      evidence.push({
        kind: "CATEGORY_KEYWORD",
        text: evidenceText("Mentions ", hits),
      });
      break;
    }
  }

  let industry: string | null = null;
  let industryHits: string[] = [];
  for (const [name, words] of industryTerms) {
    const hits = matchedTerms(text, words);
    if (hits.length > industryHits.length) {
      industry = name;
      industryHits = hits;
    }
  }
  if (industry) {
    evidence.push({
      kind: "INDUSTRY_KEYWORD",
      text: evidenceText("Industry terms: ", industryHits),
    });
  }

  const geography = geographyTerms
    .filter(([, words]) => matchedTerms(text, words).length > 0)
    .map(([code]) => code)
    .sort();
  if (geography.length > 0) {
    evidence.push({
      kind: "GEOGRAPHY",
      text: evidenceText("Places: ", geography),
    });
  }

  const active = vocabulary.targets.filter((target) => target.isActive);
  const signalTerms = terms3(text);
  const twinTerms = new Set<string>();
  let twinFit = 0;
  for (const target of active) {
    const targetText = `${target.name} ${target.category} ${target.description}`;
    twinFit = Math.max(twinFit, commercialFit(text, targetText));
    for (const word of terms3(targetText)) {
      if (signalTerms.has(word)) twinTerms.add(word);
    }
  }
  if (twinTerms.size > 0) {
    evidence.push({
      kind: "TWIN_TERMS",
      text: evidenceText(
        "Matches your business terms: ",
        [...twinTerms].sort(),
      ),
    });
  }
  evidence.push({ kind: "SOURCE", text: `From a ${sourceLabels[source]}` });

  const freshness = candidate.publishedAt
    ? freshnessScore(candidate.publishedAt, now)
    : 0;
  const score =
    0.45 * Math.min(1, twinFit * 2) +
    0.25 * (demandCategory === "GENERAL" ? 0 : 1) +
    0.15 * freshness +
    0.15 * sourceTrust[source];

  return {
    industry,
    geography,
    demandCategory,
    confidenceBps: Math.round(Math.min(1, Math.max(0, score)) * 10_000),
    evidence,
  };
}

// --- Business Twin matching ----------------------------------------------------

export type TwinMatch = {
  targetKind: "OFFERING" | "CAPABILITY";
  targetId: string;
  name: string;
  fitScore: number;
  inputs: ScoreInputs;
};

/** Scores a candidate against every active offering and capability. */
export function matchAgainstTwin(
  candidate: SignalCandidate,
  vocabulary: TwinVocabulary,
  now: Date,
  limit: number,
): TwinMatch[] {
  const matches: TwinMatch[] = [];
  for (const target of vocabulary.targets) {
    if (!target.isActive) continue;
    const assessed = assessOpportunity(
      {
        signal: {
          title: candidate.title,
          summary: candidate.excerpt,
          // An undated item earns no freshness credit.
          observedAt: candidate.publishedAt ?? "1970-01-01T00:00:00.000Z",
        },
        target,
        evidenceCount: target.evidenceCount,
        scoring: vocabulary.scoring,
      },
      null,
      now,
    );
    if (assessed.fitScore === null || assessed.inputs.commercialFit === 0)
      continue;
    matches.push({
      targetKind: target.kind,
      targetId: target.id,
      name: target.name,
      fitScore: assessed.fitScore,
      inputs: assessed.inputs,
    });
  }
  return matches
    .sort(
      (a, b) => b.fitScore - a.fitScore || a.targetId.localeCompare(b.targetId),
    )
    .slice(0, Math.max(0, limit));
}

// --- robots.txt -----------------------------------------------------------------

type RobotsGroup = {
  agents: string[];
  rules: { allow: boolean; path: string }[];
};

function parseRobots(text: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | null = null;
  let lastWasAgent = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((key === "allow" || key === "disallow") && current) {
      lastWasAgent = false;
      if (value !== "")
        current.rules.push({ allow: key === "allow", path: value });
    } else {
      lastWasAgent = false;
    }
  }
  return groups;
}

function ruleMatches(rulePath: string, path: string): boolean {
  const anchored = rulePath.endsWith("$");
  const body = anchored ? rulePath.slice(0, -1) : rulePath;
  const pattern = body.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${pattern}${anchored ? "$" : ""}`).test(path);
}

/** RFC 9309: the most specific matching group applies; the longest rule wins. */
export function robotsAllows(
  robotsTxt: string,
  agent: string,
  path: string,
): boolean {
  const groups = parseRobots(robotsTxt);
  const name = agent.toLowerCase();
  const specific = groups.filter((group) => group.agents.includes(name));
  const chosen =
    specific.length > 0
      ? specific
      : groups.filter((group) => group.agents.includes("*"));
  let verdict: { allow: boolean; length: number } | null = null;
  for (const group of chosen) {
    for (const rule of group.rules) {
      if (!ruleMatches(rule.path, path)) continue;
      const length = rule.path.length;
      if (
        !verdict ||
        length > verdict.length ||
        (length === verdict.length && rule.allow)
      ) {
        verdict = { allow: rule.allow, length };
      }
    }
  }
  return verdict ? verdict.allow : true;
}
