import { test as base, expect, type Route } from "@playwright/test";

export const test = base.extend({
  browser: [
    async ({ browserName, channel, headless, launchOptions, playwright }, use) => {
      const cdpEndpoint = process.env.PLAYWRIGHT_CDP_ENDPOINT?.trim();
      if (cdpEndpoint && browserName !== "chromium") {
        throw new Error("PLAYWRIGHT_CDP_ENDPOINT can only be used with the chromium project");
      }

      const browser = cdpEndpoint
        ? await playwright.chromium.connectOverCDP(cdpEndpoint)
        : await playwright[browserName].launch({ ...launchOptions, channel, headless });

      try {
        // Playwright's fixture `use` is not a React hook; finally guarantees browser cleanup.
        // oxlint-disable-next-line react-hooks/rules-of-hooks
        await use(browser);
      } finally {
        await browser.close();
      }
    },
    { scope: "worker" },
  ],
});

export async function fulfillNavigation(route: Route, location: string): Promise<void> {
  await route.fulfill({
    status: 200,
    contentType: "text/html",
    body: `<!doctype html><script>window.location.replace(${JSON.stringify(location)});</script>`,
  });
}

export { expect };
