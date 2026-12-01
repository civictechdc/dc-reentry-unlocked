import { expect, test } from "@playwright/test";

/**
 * DELIBERATE REHEARSAL FAILURE — must never merge. Fails on purpose after
 * the app has fully booted (results list rendered), for failure rehearsals.
 */
test.describe("rehearsal failure", () => {
  test("deliberately fails an assertion after the results list has rendered following the Compose boot", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator(".unit-list article").first()).toBeVisible({
      timeout: 20_000,
    });
    expect(true, "deliberate rehearsal failure — this spec must never merge").toBe(false);
  });
});
