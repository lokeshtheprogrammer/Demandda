import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classifySignal,
  dedupeKey,
  matchAgainstTwin,
  parseCkan,
  parseCsv,
  parseFeed,
  parseMappedJson,
  parseOcds,
  robotsAllows,
  rowsToItems,
  scrubPersonalData,
  toCandidate,
} from "../dist/demand-discovery.js";

const now = new Date("2026-12-10T00:00:00Z");

test("RSS 2.0 items are parsed with CDATA, entities and dates", () => {
  const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>News</title>
    <item><title><![CDATA[Hotels seek NRI tax advisers]]></title>
      <link>https://news.example.com/a?x=1&amp;y=2</link>
      <guid isPermaLink="false">a-1</guid>
      <pubDate>Mon, 07 Dec 2026 10:00:00 GMT</pubDate>
      <description>&lt;p&gt;Demand for &amp; filing help&lt;/p&gt;</description></item>
    <item><title>Second</title><link>https://news.example.com/b</link></item>
  </channel></rss>`;
  const items = parseFeed(xml);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    externalId: "a-1",
    url: "https://news.example.com/a?x=1&y=2",
    title: "Hotels seek NRI tax advisers",
    summary: "<p>Demand for & filing help</p>",
    publishedAt: "2026-12-07T10:00:00.000Z",
  });
  assert.equal(items[1].publishedAt, null);
});

test("Atom entries are parsed, preferring the alternate link", () => {
  const xml = `<feed xmlns="http://www.w3.org/2005/Atom">
    <entry><id>urn:1</id><title type="html">Tender &amp; RFP</title>
      <link rel="self" href="https://x.example.com/self"/>
      <link rel="alternate" href="https://x.example.com/post"/>
      <updated>2026-12-01T00:00:00Z</updated><summary>Short</summary></entry></feed>`;
  const [item] = parseFeed(xml);
  assert.equal(item.url, "https://x.example.com/post");
  assert.equal(item.title, "Tender & RFP");
  assert.equal(item.externalId, "urn:1");
});

test("malformed feeds yield no items instead of throwing", () => {
  assert.deepEqual(parseFeed("not xml at all"), []);
  assert.deepEqual(parseFeed("<rss><channel><item><title>x"), []);
});

test("CKAN package_search results become dataset items", () => {
  const items = parseCkan(
    {
      success: true,
      result: {
        results: [
          {
            id: "d1",
            name: "tax-returns-2026",
            title: "Tax returns filed 2026",
            notes: "Counts by state",
            metadata_modified: "2026-11-30T12:00:00",
          },
        ],
      },
    },
    "https://data.example.gov",
  );
  assert.deepEqual(items, [
    {
      externalId: "d1",
      url: "https://data.example.gov/dataset/tax-returns-2026",
      title: "Tax returns filed 2026",
      summary: "Counts by state",
      publishedAt: "2026-11-30T12:00:00.000Z",
    },
  ]);
  assert.deepEqual(
    parseCkan({ success: false }, "https://data.example.gov"),
    [],
  );
});

test("OCDS releases become tender items with the buyer in the summary", () => {
  const items = parseOcds(
    {
      releases: [
        {
          ocid: "ocds-1",
          date: "2026-12-02T00:00:00Z",
          buyer: { name: "City Council" },
          tender: {
            title: "Supply of ceramic planters",
            description: "Lobby refresh",
            documents: [{ url: "https://tenders.example.gov/1" }],
          },
        },
        { ocid: "ocds-2" },
      ],
    },
    "https://tenders.example.gov/releases",
  );
  assert.equal(items.length, 1);
  assert.equal(items[0].externalId, "ocds-1");
  assert.equal(items[0].url, "https://tenders.example.gov/1");
  assert.match(items[0].summary, /City Council/);
});

test("mapped JSON follows a dotted items path and field map", () => {
  const items = parseMappedJson(
    {
      data: {
        hits: [
          {
            headline: "Funding round",
            link: "https://m.example.com/1",
            when: "2026-12-03",
            body: "Raised",
          },
        ],
      },
    },
    {
      itemsPath: "data.hits",
      title: "headline",
      url: "link",
      publishedAt: "when",
      summary: "body",
    },
  );
  assert.equal(items[0].title, "Funding round");
  assert.equal(items[0].publishedAt, "2026-12-03T00:00:00.000Z");
  assert.deepEqual(
    parseMappedJson({}, { itemsPath: "missing", title: "t", url: "u" }),
    [],
  );
});

test("CSV parsing handles quotes, escaped quotes, CRLF and blank lines", () => {
  const rows = parseCsv(
    'title,url,notes\r\n"Hotel, Mumbai","https://a.example.com","He said ""yes"""\r\n\r\nLast,https://b.example.com,\n',
  );
  assert.deepEqual(rows, [
    ["title", "url", "notes"],
    ["Hotel, Mumbai", "https://a.example.com", 'He said "yes"'],
    ["Last", "https://b.example.com", ""],
  ]);
  const items = rowsToItems(rows, {
    title: "title",
    url: "url",
    summary: "notes",
  });
  assert.equal(items.length, 2);
  assert.equal(items[0].summary, 'He said "yes"');
  assert.throws(
    () => rowsToItems(rows, { title: "nope", url: "url" }),
    /column/,
  );
});

test("emails and phone numbers are removed from excerpts", () => {
  const text =
    "Contact ravi.k@example.com or +91 98765 43210 / (022) 2345-6789 about 2026 filings.";
  const scrubbed = scrubPersonalData(text);
  assert.doesNotMatch(scrubbed, /example\.com/);
  assert.doesNotMatch(scrubbed, /98765/);
  assert.doesNotMatch(scrubbed, /2345-6789/);
  assert.match(scrubbed, /2026 filings/);
});

test("a candidate keeps only a short, scrubbed excerpt and a safe URL", () => {
  const long =
    "<b>Hotels</b> need help. " +
    "word ".repeat(400) +
    " mail me at a@b.example";
  const candidate = toCandidate(
    {
      url: "https://news.example.com/x",
      title: "  Big   news  ",
      summary: long,
      publishedAt: "2026-12-01T00:00:00.000Z",
    },
    now,
  );
  assert.equal(candidate.title, "Big news");
  assert.ok(candidate.excerpt.length <= 500);
  assert.doesNotMatch(candidate.excerpt, /<b>/);
  assert.doesNotMatch(candidate.excerpt, /@/);
  assert.equal(
    toCandidate(
      { url: "javascript:alert(1)", title: "x y z", summary: "" },
      now,
    ),
    null,
  );
  assert.equal(
    toCandidate({ url: "https://ok.example.com", title: "", summary: "" }, now),
    null,
  );
  const future = toCandidate(
    {
      url: "https://ok.example.com",
      title: "Later",
      summary: "",
      publishedAt: "2030-01-01T00:00:00.000Z",
    },
    now,
  );
  assert.equal(future.publishedAt, null);
});

const vocabulary = {
  targets: [
    {
      kind: "OFFERING",
      id: "o1",
      name: "NRI tax filing",
      category: "tax",
      description: "Capital gains and NRI tax returns",
      isActive: true,
      evidenceCount: 2,
    },
    {
      kind: "CAPABILITY",
      id: "c1",
      name: "Ceramic planters",
      category: "plants",
      description: "Lobby planters",
      isActive: true,
      evidenceCount: 0,
    },
    {
      kind: "OFFERING",
      id: "o2",
      name: "Archived thing",
      category: "tax",
      description: "NRI tax",
      isActive: false,
      evidenceCount: 0,
    },
  ],
  scoring: { evidenceBps: 4500, freshnessBps: 2000, commercialBps: 3500 },
};

test("classification names industry, geography and category with evidence", () => {
  const candidate = toCandidate(
    {
      url: "https://tenders.example.gov/9",
      title: "Tender for NRI tax return filing support in Dubai and Mumbai",
      summary: "Government RFP invites bids from tax advisers.",
      publishedAt: "2026-12-08T00:00:00.000Z",
    },
    now,
  );
  const result = classifySignal(
    candidate,
    vocabulary,
    "PUBLIC_PROCUREMENT",
    now,
  );
  assert.equal(result.demandCategory, "TENDER");
  assert.equal(result.industry, "FINANCE_TAX");
  assert.deepEqual(result.geography, ["AE", "IN"]);
  assert.ok(result.confidenceBps > 5000);
  assert.ok(result.evidence.some((e) => e.kind === "CATEGORY_KEYWORD"));
  assert.ok(result.evidence.some((e) => e.kind === "TWIN_TERMS"));
  assert.ok(result.evidence.every((e) => e.text.length <= 200));
});

test("an unrelated, undated signal gets low confidence and no category", () => {
  const candidate = toCandidate(
    {
      url: "https://news.example.com/z",
      title: "Local football results",
      summary: "Scores from the weekend",
    },
    now,
  );
  const result = classifySignal(candidate, vocabulary, "NEWS", now);
  assert.equal(result.demandCategory, "GENERAL");
  assert.equal(result.industry, null);
  assert.ok(result.confidenceBps < 2500);
});

test("twin matching ranks active targets by fit and skips inactive ones", () => {
  const candidate = toCandidate(
    {
      url: "https://n.example.com/1",
      title: "NRI tax returns demand rises",
      summary: "Capital gains filing",
      publishedAt: "2026-12-08T00:00:00.000Z",
    },
    now,
  );
  const matches = matchAgainstTwin(candidate, vocabulary, now, 5);
  assert.equal(matches[0].targetId, "o1");
  assert.ok(matches[0].fitScore > 0);
  assert.ok(matches.every((m) => m.targetId !== "o2"));
  assert.ok(matches.length <= 5);
  for (let i = 1; i < matches.length; i++) {
    assert.ok(matches[i - 1].fitScore >= matches[i].fitScore);
  }
});

test("dedupe keys are stable per source and prefer the external id", () => {
  const a = dedupeKey("s1", { externalId: "x", url: "https://a.example.com" });
  assert.equal(
    a,
    dedupeKey("s1", { externalId: "x", url: "https://other.example.com" }),
  );
  assert.notEqual(
    a,
    dedupeKey("s2", { externalId: "x", url: "https://a.example.com" }),
  );
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("robots.txt rules for our agent or * decide whether a path may be fetched", () => {
  const robots =
    "User-agent: *\nDisallow: /private\nAllow: /private/feed\n\nUser-agent: DemanddaBot\nDisallow: /nobots\n";
  assert.equal(robotsAllows(robots, "DemanddaBot", "/nobots/rss"), false);
  assert.equal(robotsAllows(robots, "DemanddaBot", "/private/x"), true);
  assert.equal(robotsAllows(robots, "OtherBot", "/private/x"), false);
  assert.equal(robotsAllows(robots, "OtherBot", "/private/feed.xml"), true);
  assert.equal(robotsAllows("", "DemanddaBot", "/anything"), true);
  assert.equal(
    robotsAllows("User-agent: *\nDisallow: /\n", "DemanddaBot", "/feed"),
    false,
  );
});
