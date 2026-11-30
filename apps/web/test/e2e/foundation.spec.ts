import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";

test("visitors can navigate to product information and see live sign-in status", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page).toHaveTitle("Demandda");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.getByRole("link", { name: "See how it works" }).click();
  await expect(page).toHaveURL(/#how-it-works$/);

  const result = await new AxeBuilder({ page }).analyze();
  expect(result.violations).toEqual([]);

  await page.getByRole("link", { name: "Sign in" }).click();
  await expect(
    page.getByText(
      "Workspace sign-in is unavailable in this foundation build.",
    ),
  ).toBeVisible();
  const loginResult = await new AxeBuilder({ page }).analyze();
  expect(loginResult.violations).toEqual([]);
});

test("landing layout fits the PRD viewport widths", async ({
  page,
}, testInfo) => {
  for (const width of [360, 390, 768, 1024, 1440, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(width);
    if (width === 390 || width === 1440) {
      await page.screenshot({
        path: testInfo.outputPath(`landing-${width}.png`),
        fullPage: true,
      });
    }
  }
});

test("unauthenticated visitors are redirected away from workspace pages", async ({
  page,
}) => {
  await page.goto("/app");
  await expect(page).toHaveURL(/\/login$/);
  await page.goto("/app/12345678-1234-1234-1234-123456789012");
  await expect(page).toHaveURL(/\/login$/);
});
