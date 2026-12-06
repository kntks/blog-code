import { expect, test } from "./fixtures";

for (const width of [375, 1280]) {
  test(`Japanese learning layout fits a ${width}px viewport`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "DPoP学習ラボ" })).toBeVisible();
    await expect(page.getByRole("table")).toContainText("トークンと鍵の管理者");
    if (width === 375) {
      const comparison = page.getByRole("region", { name: "シナリオ比較表" });
      await expect(
        page.getByText("表を横にスクロールすると、すべてのシナリオを確認できます。"),
      ).toBeVisible();
      expect(
        await comparison.evaluate((element) => element.scrollWidth > element.clientWidth),
      ).toBe(true);
      await comparison.focus();
      await page.keyboard.press("ArrowRight");
      await expect
        .poll(() => comparison.evaluate((element) => element.scrollLeft))
        .toBeGreaterThan(0);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
    const navigation = page.getByRole("navigation", { name: "メインナビゲーション" });
    await expect(navigation.getByRole("link", { name: "学習ガイド" })).toHaveClass(/active/);
    await page.route("**/api/confidential-par/session", (route) =>
      route.fulfill({ json: { csrfToken: "test-csrf", authenticated: false, traces: [] } }),
    );
    await navigation.getByRole("link", { name: "Confidential Client + PAR", exact: true }).click();
    await expect(page.getByRole("heading", { name: "PARによる認可リクエスト" })).toBeVisible();
    await expect(navigation.getByRole("link", { name: "学習ガイド" })).not.toHaveClass(/active/);
    await expect(
      navigation.getByRole("link", { name: "Confidential Client + PAR", exact: true }),
    ).toHaveClass(/active/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
      true,
    );
  });
}

test("navigation supports keyboard focus and system appearance", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  const main = page.getByRole("main");
  const darkColor = await main.evaluate((element) => getComputedStyle(element).color);
  await page.keyboard.press("Tab");
  const guide = page.getByRole("link", { name: "学習ガイド", exact: true });
  await expect(guide).toBeFocused();
  expect(await guide.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("solid");
  await page.emulateMedia({ colorScheme: "light" });
  expect(await main.evaluate((element) => getComputedStyle(element).color)).not.toBe(darkColor);
});

test("press feedback is immediate and respects reduced motion", async ({ page }) => {
  await page.goto("/public");
  const login = page.getByRole("button", { name: "Keycloakでログイン" });
  const bounds = await login.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2);
  await page.mouse.down();
  expect(await login.evaluate((element) => getComputedStyle(element).transform)).not.toBe("none");
  await page.emulateMedia({ reducedMotion: "reduce" });
  expect(await login.evaluate((element) => getComputedStyle(element).transform)).toBe("none");
  // Release outside the button, so this presentation check never starts OAuth.
  await page.mouse.move(0, 0);
  await page.mouse.up();
});
