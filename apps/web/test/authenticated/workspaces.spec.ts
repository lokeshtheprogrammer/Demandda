import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

test("OIDC users can create and switch workspaces and sign out", async ({
  page,
}, testInfo) => {
  await page.goto("/login");
  await page
    .getByRole("button", { name: "Continue with your identity provider" })
    .click();
  await expect(page).toHaveURL(/\/app$/);
  await expect(
    page.getByRole("heading", { name: "Your workspaces" }),
  ).toBeVisible();
  const fixture = Date.now().toString(36);

  async function create(name: string, slug: string) {
    await page.getByLabel("Workspace name").fill(name);
    await page.getByLabel("Workspace address").fill(slug);
    await page.getByRole("button", { name: "Create workspace" }).click();
    await expect(page.getByRole("heading", { name })).toBeVisible();
  }

  // Names carry the per-run fixture so the switch below can only match the
  // workspace this run created, not one left behind by an earlier run.
  const nursery = "Nursery test workspace " + fixture;
  await create(nursery, "nursery-" + fixture);
  await page.getByRole("link", { name: "Workspaces" }).first().click();
  await create("Advisory test workspace " + fixture, "advisory-" + fixture);
  await page.getByRole("link", { name: "Workspaces" }).first().click();
  await page.getByRole("link", { name: nursery, exact: true }).first().click();
  await expect(page.getByRole("heading", { name: nursery })).toBeVisible();

  await expect(page.getByRole("link", { name: "Sign in" })).toHaveCount(0);
  const theme = page.getByRole("combobox", { name: "Theme" });
  const appearance = page.locator(".account-surface");
  await theme.selectOption("dark");
  await expect(appearance).toHaveClass(/dark/);
  await page.reload();
  await expect(theme).toHaveValue("dark");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.emulateMedia({ colorScheme: "dark" });
  await theme.selectOption("system");
  await expect(appearance).toHaveClass(/dark/);
  await page.emulateMedia({ colorScheme: "light" });
  await expect(appearance).not.toHaveClass(/dark/);
  await theme.selectOption("light");
  await page.getByLabel("Industry").fill("Commercial nursery");
  await page
    .getByLabel("Business description")
    .fill("Supplies ornamental plants to hotels.");
  await page.getByLabel("Markets, one per line").fill("Tamil Nadu");
  await page.getByRole("button", { name: "Save business profile" }).click();
  await expect(page.getByRole("status")).toHaveText("Business profile saved.");
  await page.reload();
  await expect(page.getByLabel("Industry")).toHaveValue("Commercial nursery");
  await expect(page.getByLabel("Markets, one per line")).toHaveValue(
    "Tamil Nadu",
  );
  const workspaceUrl = page.url();
  for (const width of [360, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(page.getByRole("heading", { name: nursery })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    if (width < 768) {
      const region = await page
        .getByRole("complementary", { name: "Account" })
        .boundingBox();
      expect(region?.height).toBeLessThan(100);
    }
    if (width === 390 || width === 1440) {
      expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`workspace-${width}.png`),
        fullPage: true,
      });
    }
  }

  await page.getByRole("link", { name: "View offerings" }).click();
  await expect(page.getByText("No offerings recorded.")).toBeVisible();
  await page.getByLabel("SKU").fill("plant-" + fixture);
  await page.getByLabel("Offering name").fill("Commercial planter");
  await page.getByLabel("Category").fill("Plants");
  await page.getByLabel("Unit code").fill("plant");
  await page.getByLabel("Currency code").fill("INR");
  await page.getByLabel("Minimum unit price").fill("249.000001");
  await page.getByLabel("Maximum unit price").fill("250.10");
  await page.getByLabel("Minimum order (optional)").fill("10.5");
  await page.getByRole("button", { name: "Add offering" }).click();
  await expect(
    page.getByRole("heading", { name: "Commercial planter" }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByText("INR 249.000001 to 250.1 per plant"),
  ).toBeVisible();
  await page.getByText("Minimum order 10.5 plant").waitFor();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("workspace-offerings.png"),
    fullPage: true,
  });
  await page
    .getByRole("link", { name: "Capacity for Commercial planter" })
    .click();
  await page.getByLabel("Start date").fill("2027-01-01");
  await page.getByLabel("End date (excluded)").fill("2027-01-08");
  await page.getByLabel("Available quantity in plant").fill("500.25");
  await page.getByRole("button", { name: "Save window" }).click();
  await expect(
    page
      .locator("ul.workspace-list")
      .first()
      .getByText("Available 500.25 plant", { exact: true }),
  ).toBeVisible();
  await page.reload();
  await expect(
    page
      .locator("ul.workspace-list")
      .first()
      .getByText("Available 500.25 plant", { exact: true }),
  ).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("workspace-capacity.png"),
    fullPage: true,
  });
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Withdraw window" }).click();
  await expect(page.getByText("No capacity windows declared.")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Linked resources" }),
  ).toBeVisible();
  await expect(
    page.getByText("No resources are linked to this offering."),
  ).toBeVisible();
  const quoteForm = page.getByRole("form", { name: "Quote linked resources" });
  await quoteForm.getByLabel("Units of plant").fill("2");
  await quoteForm.getByLabel("Quote from").fill("2027-01-01");
  await quoteForm.getByLabel("Quote until").fill("2027-01-08");
  await quoteForm.getByRole("button", { name: "Quote" }).click();
  await expect(
    page.getByRole("heading", { name: "Quote: no capacity" }),
  ).toBeVisible();
  await expect(
    page.getByText("No linked resource covers this window."),
  ).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.getByLabel("Start date").fill("2027-01-01");
  await page.getByLabel("End date (excluded)").fill("2027-01-08");
  await page.getByLabel("Available quantity in plant").fill("480");
  await page.getByRole("button", { name: "Save window" }).click();
  await expect(
    page
      .locator("ul.workspace-list")
      .first()
      .getByText("Available 480 plant", { exact: true }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Offerings", exact: true }).click();
  await page
    .getByText("Edit or archive Commercial planter", { exact: true })
    .click();
  const edit = page
    .locator("details")
    .filter({ hasText: "Edit or archive Commercial planter" });
  await edit.getByLabel("Offering name").fill("Revised planter");
  await edit.getByRole("button", { name: "Save offering" }).click();
  await expect(
    page.getByRole("heading", { name: "Revised planter" }),
  ).toBeVisible();
  const updated = page
    .locator("details")
    .filter({ hasText: "Edit or archive Revised planter" });
  if ((await updated.getAttribute("open")) === null)
    await updated.locator("summary").click();
  page.once("dialog", (dialog) => dialog.accept());
  await updated.getByRole("button", { name: "Archive offering" }).click();
  await expect(
    page.getByRole("heading", { name: "Revised planter" }),
  ).toHaveCount(0);

  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "View business facts" }).click();
  await page.getByLabel("Key").fill("capacity.daily_units");
  await page.getByLabel("Value (JSON allowed)").fill("100");
  await page.getByLabel("Unit code").fill("UNIT");
  await page.getByLabel("Valid until").fill("2030-01-01T12:00");
  await page.getByRole("button", { name: "Save fact" }).click();
  await expect(
    page.getByRole("heading", { name: "capacity.daily_units" }),
  ).toBeVisible();
  await page.getByLabel("Key").fill("capacity.daily_units");
  await page.getByLabel("Value (JSON allowed)").fill("120");
  await page.getByLabel("Unit code").fill("UNIT");
  await page.getByRole("button", { name: "Save fact" }).click();
  await expect(page.getByText("120 UNIT")).toHaveCount(1);
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "View business economics" }).click();
  await page.getByLabel("Currency").fill("INR");
  await page.getByLabel("Unit cost in micro-units").fill("1500000");
  await page.getByLabel("Valid from").fill("2031-01-01T00:00");
  await page.getByLabel("Valid until").fill("2031-02-01T00:00");
  await page.getByRole("button", { name: "Save economics" }).click();
  await expect(page.getByText("Unit cost: 1.500000")).toBeVisible();
  await expect(page.getByText(/economics\.recorded/)).toBeVisible();
  await page.getByLabel("Currency").fill("INR");
  await page.getByLabel("Unit cost in micro-units").fill("1");
  await page.getByLabel("Valid from").fill("2031-01-15T00:00");
  await page.getByRole("button", { name: "Save economics" }).click();
  await expect(
    page.getByRole("alert").filter({ hasText: "overlaps" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "View business twin" }).click();
  await page.getByLabel("Capability name").fill("Cold chain");
  await page.getByLabel("Category").fill("Logistics");
  await page.getByRole("button", { name: "Save capability" }).click();
  await expect(page.getByRole("heading", { name: "Cold chain" })).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "View knowledge base" }).click();
  const baseName = "Product manuals " + fixture;
  const documentTitle = "Warehouse handbook " + fixture;
  await page.getByLabel("Knowledge base name").fill(baseName);
  await page.getByRole("button", { name: "Save knowledge base" }).click();
  await expect(page.getByRole("heading", { name: baseName })).toBeVisible();
  await page
    .getByRole("combobox", { name: /^Knowledge base/ })
    .selectOption({ label: baseName });
  await page.getByLabel("Document title").fill(documentTitle);
  await page
    .getByLabel("Document text")
    .fill("Cold storage holds 500 pallets per week. ".repeat(60));
  await page.getByRole("button", { name: "Save document" }).click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: /Document saved in \d+ passages/ }),
  ).toBeVisible();
  await page.getByLabel("Search text").fill("pallets");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(
    page.getByRole("heading", { name: documentTitle }).first(),
  ).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "View storage" }).click();
  await expect(
    page.getByRole("heading", { name: "Storage", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("No files yet.")).toBeVisible();
  // CI runs without S3: the presign is refused and the page reports it
  // instead of claiming the file was stored.
  await page
    .getByLabel("Plain text or Markdown file (up to 10 MB)")
    .setInputFiles({
      name: "intake.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("North dock intake checklist."),
    });
  await page.getByRole("button", { name: "Upload" }).click();
  await expect(page.getByRole("status")).toContainText(
    "STORAGE_NOT_CONFIGURED",
  );
  await expect(page.getByText("No files yet.")).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  // Demand discovery: a new active offering is scored against a new signal,
  // then a decision is recorded in the detail drawer.
  const lobby = "Ceramic lobby planter";
  await page.getByRole("link", { name: "View offerings" }).click();
  await page.getByLabel("SKU").fill("lobby-" + fixture);
  await page.getByLabel("Offering name").fill(lobby);
  await page.getByLabel("Category").fill("Plants");
  await page.getByLabel("Unit code").fill("plant");
  await page.getByLabel("Currency code").fill("INR");
  await page.getByLabel("Minimum unit price").fill("249");
  await page.getByLabel("Maximum unit price").fill("250");
  await page.getByRole("button", { name: "Add offering" }).click();
  await expect(page.getByRole("heading", { name: lobby })).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Discover demand" }).click();
  await expect(
    page.getByRole("heading", { name: "Demand discovery" }),
  ).toBeVisible();
  const signalTitle = "Hotel lobby planter tender " + fixture;
  await page.getByLabel("Signal title").fill(signalTitle);
  await page.getByLabel("Source", { exact: true }).selectOption("RFQ");
  await page
    .getByLabel("Observed on")
    .fill(new Date().toISOString().slice(0, 10));
  await page
    .getByLabel("Summary (optional)")
    .fill("Hotels need ceramic planters for lobby refresh");
  await page.getByRole("button", { name: "Save signal" }).click();
  await expect(page.getByRole("status")).toHaveText("Demand signal saved.");
  await page
    .getByLabel("Offering or capability to score")
    .selectOption({ label: lobby });
  await page.getByRole("button", { name: "Score match" }).click();
  await expect(page.getByRole("status")).toHaveText("Match scored.");
  const card = page.getByRole("article").filter({ hasText: lobby }).first();
  await expect(card.getByText(/\d+\/100 fit/)).toBeVisible();
  await expect(card.getByText("Unknown").first()).toBeVisible();
  await card.getByRole("button", { name: "View details for " + lobby }).click();
  const drawer = page.getByRole("dialog", { name: lobby });
  await expect(drawer).toBeVisible();
  await drawer.getByRole("tab", { name: "Summary" }).click();
  await page.keyboard.press("ArrowRight");
  await expect(drawer.getByRole("tab", { name: "Economics" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await drawer.getByRole("tab", { name: "Decision" }).click();
  await drawer.getByRole("radio", { name: "Reject" }).check();
  await drawer.getByLabel(/^Reason/).fill("Lobby scale does not match");
  await drawer.getByRole("button", { name: "Record decision" }).click();
  await expect(drawer.getByText("Lobby scale does not match")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  // A new economics version after scoring makes the match stale; re-scoring clears it.
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "View business economics" }).click();
  await page.getByLabel("Currency").fill("INR");
  await page.getByLabel("Unit cost in micro-units").fill("2000000");
  await page.getByLabel("Valid from").fill("2031-03-01T00:00");
  await page.getByLabel("Valid until").fill("2031-04-01T00:00");
  await page.getByRole("button", { name: "Save economics" }).click();
  await expect(page.getByText("Unit cost: 2.000000")).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Discover demand" }).click();
  await expect(
    page.getByRole("heading", { name: "Demand discovery" }),
  ).toBeVisible();
  await expect(page.getByText("the economics changed").first()).toBeVisible();
  await page.getByRole("button", { name: /Re-score all stale/ }).click();
  await expect(page.getByText("the economics changed")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Capability capacity links" }),
  ).toBeVisible();
  await page.setViewportSize({ width: 360, height: 900 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    360,
  );
  // Metadata titles are applied after client navigation; wait for it so the
  // axe check reads the settled document.
  await expect(page).toHaveTitle("Demand discovery | Demandda");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Continue setup" }).click();
  await expect(page.getByText("0 of 5 steps complete.")).toBeVisible();
  await page.getByRole("button", { name: "Confirm step 1" }).click();
  await expect(page.getByText("1 of 5 steps complete.")).toBeVisible();
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Workspace settings" }).click();
  await page.getByLabel("Retention days").fill("90");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("status")).toHaveText("Settings saved.");
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Manage team" }).click();
  await expect(
    page.getByRole("heading", { name: "Team", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "You", exact: true }),
  ).toBeVisible();
  await page.getByLabel("Email").fill("invitee@example.invalid");
  await page.getByRole("button", { name: "Issue invitation" }).click();
  await expect(page.getByText(/ADMIN · PENDING/)).toBeVisible();
  await page.getByRole("button", { name: "Revoke" }).first().click();
  await expect(page.getByText(/ADMIN · REVOKED/)).toBeVisible();
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  // AI employee: a goal, a run refused before any budget exists, a budget, an
  // enabled tool, a run that reserves its cost, a refusal over the remaining
  // budget, and the live status connection.
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "AI employee" }).click();
  await expect(
    page.getByRole("heading", { name: "AI employee" }),
  ).toBeVisible();
  await expect(page).toHaveTitle("AI employee | Demandda");
  await expect(
    page.getByRole("status").filter({ hasText: "Live updates connected" }),
  ).toBeVisible();
  const goal = "Nursery RFQ follow-up " + fixture;
  await page.getByLabel("Goal title").fill(goal);
  await page.getByLabel("Objective").fill("Score inbound RFQs weekly");
  await page.getByRole("button", { name: "Create goal" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Goal created." }),
  ).toBeVisible();
  await page.locator("#run-goal").selectOption({ label: goal });
  await page.locator("#run-cost").fill("400000");
  await page
    .getByRole("button", { name: "Queue run and reserve budget" })
    .click();
  await expect(
    page.locator(".assistant-error", {
      hasText: "Set a monthly budget before running an agent.",
    }),
  ).toBeVisible();
  await page.getByLabel("Monthly limit in micro-units").fill("1000000");
  await page.getByRole("button", { name: "Save monthly budget" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Monthly budget saved." }),
  ).toBeVisible();
  const toolToggle = page
    .getByRole("region", { name: "Tools" })
    .getByRole("checkbox", { name: /^knowledge\.search/ });
  await toolToggle.click();
  await expect(toolToggle).toBeChecked();
  await expect(
    page.getByRole("status").filter({ hasText: "knowledge.search enabled." }),
  ).toBeVisible();
  await page
    .getByRole("region", { name: "Start a bounded run" })
    .getByRole("checkbox", { name: "knowledge.search", exact: true })
    .check();
  await page
    .getByRole("button", { name: "Queue run and reserve budget" })
    .click();
  await expect(
    page
      .getByRole("status")
      .filter({ hasText: "Run queued with 400,000 micro-units reserved." }),
  ).toBeVisible();
  await expect(page.getByText(/^Queued for /)).toBeVisible();
  await page.locator("#run-cost").fill("700000");
  await page
    .getByRole("button", { name: "Queue run and reserve budget" })
    .click();
  await expect(page.locator(".assistant-error")).toContainText(
    "above the remaining monthly budget",
  );
  await expect(page.getByText(/^Refused: over budget for /)).toBeVisible();
  // Task progress arrives on the live stream; nothing has run a tool yet.
  await expect(
    page.getByRole("heading", { name: "Task progress" }),
  ).toBeVisible();
  await expect(page.getByText("No task progress yet.")).toBeVisible();

  // Chat: a member posts a message and proposes a goal, which stays pending.
  // The proposer cannot approve it, and the refusal is shown in the page.
  await expect(
    page.getByRole("heading", { name: "Assistant chat" }),
  ).toBeVisible();
  const message = "Prioritise the EU pilot " + fixture;
  await page.getByLabel("Message", { exact: true }).fill(message);
  await page
    .getByRole("checkbox", { name: "Propose a goal from this message" })
    .check();
  await page.getByLabel("Proposed goal title").fill("EU pilot " + fixture);
  await page.getByLabel("Proposed goal objective").fill("Run the pilot");
  await page.getByRole("button", { name: "Send message", exact: true }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Proposal sent for approval." }),
  ).toBeVisible();
  const transcript = page.getByRole("list", { name: "Chat transcript" });
  await expect(transcript).toContainText(message);
  await expect(transcript).toContainText("Pending approval");
  await page.getByRole("button", { name: "Approve proposal" }).click();
  await expect(page.locator(".assistant-error")).toContainText(
    "cannot decide a proposal you made",
  );
  await expect(transcript).toContainText("Pending approval");
  await checkResponsive(page);
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Engagement", exact: true }).click();
  await expect(page).toHaveTitle("Engagement | Demandda");
  await expect(
    page.getByRole("heading", { name: "Engagement", level: 1 }),
  ).toBeVisible();
  await expect(page.getByText(/NRITAX\.AI: disabled\./)).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Approval inbox" }),
  ).toBeVisible();
  await checkResponsive(page);
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page.getByRole("link", { name: "Privacy", exact: true }).click();
  await expect(page).toHaveTitle("Privacy | Demandda");
  await expect(
    page.getByRole("heading", { name: "Privacy", level: 1 }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Request history" }),
  ).toBeVisible();
  await checkResponsive(page);
  await page.getByRole("link", { name: "Workspace", exact: true }).click();
  await page
    .getByRole("link", { name: "Commercial analytics", exact: true })
    .click();
  await expect(page).toHaveTitle("Commercial analytics | Demandda");
  await expect(
    page.getByRole("heading", { name: "Commercial analytics", level: 1 }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Download CSV" })).toBeVisible();
  await checkResponsive(page);
  await page.getByRole("link", { name: "Workspace", exact: true }).click();

  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.goto(workspaceUrl);
  await expect(page).toHaveURL(/\/login$/);
});

// Six-width responsive and WCAG 2.2 AA check for the current page. Every width must
// be free of horizontal page scroll, and axe must report no violations at any width.
async function checkResponsive(page: Page) {
  for (const width of [360, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations).toEqual([]);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
}

// BEGIN C2
// The demo-advisory membership comes from tests/security/e2e-demo-membership.sql,
// which CI runs with the migration role before this suite (ANALYST, ACTIVE).
const demoAdvisoryId = "20000000-0000-4000-8000-0000000000a1";

test("demo workspaces carry the demo banner and normal ones do not", async ({
  page,
}) => {
  await page.goto("/login");
  await page
    .getByRole("button", { name: "Continue with your identity provider" })
    .click();
  await expect(page).toHaveURL(/\/app$/);

  await page.goto("/app/" + demoAdvisoryId);
  await expect(
    page.getByRole("heading", { name: "Demo advisory practice (synthetic)" }),
  ).toBeVisible();
  const banner = page.getByRole("note", { name: "Demo workspace" });
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("Demo workspace.");
  await expect(banner).toContainText("External sends are disabled.");
  expect((await new AxeBuilder({ page }).analyze()).violations).toEqual([]);

  const fixture = Date.now().toString(36);
  const name = "Plain test workspace " + fixture;
  await page.goto("/app");
  await page.getByLabel("Workspace name").fill(name);
  await page.getByLabel("Workspace address").fill("plain-" + fixture);
  await page.getByRole("button", { name: "Create workspace" }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
  await expect(page.getByRole("note", { name: "Demo workspace" })).toHaveCount(
    0,
  );
  await expect(page.getByText("External sends are disabled.")).toHaveCount(0);
});
// END C2
