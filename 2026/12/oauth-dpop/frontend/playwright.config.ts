import { defineConfig, devices } from "@playwright/test";

/**
 * Read environment variables from file.
 * https://github.com/motdotla/dotenv
 */
// import dotenv from 'dotenv';
// import path from 'path';
// dotenv.config({ path: path.resolve(__dirname, '.env') });

/**
 * See https://playwright.dev/docs/test-configuration.
 */
const live = process.env.DPOP_LIVE === "1";
const frontendOrigin = live ? "http://localhost:5173" : "http://localhost:5174";
if (live && !["confidential", "confidential-par"].includes(process.env.DPOP_LIVE_PROFILE ?? "")) {
  throw new Error("Live integration requires an explicit BFF profile");
}
const useCDP = Boolean(process.env.PLAYWRIGHT_CDP_ENDPOINT?.trim());

const browserProjects = [
  {
    name: "chromium",
    use: { ...devices["Desktop Chrome"] },
  },
  {
    name: "firefox",
    use: { ...devices["Desktop Firefox"] },
  },
  {
    name: "webkit",
    use: { ...devices["Desktop Safari"] },
  },
];

export default defineConfig({
  testDir: "./tests",
  testMatch: live ? "**/live-integration.spec.ts" : undefined,
  testIgnore: live ? [] : ["**/live-integration.spec.ts"],
  /* Run tests in files in parallel */
  fullyParallel: true,
  /* Fail the build on CI if you accidentally left test.only in the source code. */
  forbidOnly: !!process.env.CI,
  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,
  /* Opt out of parallel tests on CI. */
  workers: process.env.CI ? 1 : undefined,
  /* Reporter to use. See https://playwright.dev/docs/test-reporters */
  reporter: "html",
  /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
  use: {
    baseURL: frontendOrigin,

    /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
    // Live authorization exchanges must not be persisted in Playwright artifacts.
    trace: live ? "off" : "on-first-retry",
    screenshot: "off",
    video: "off",
  },

  /* CDP endpoints only speak to Chromium; otherwise run the full browser matrix. */
  projects: useCDP ? browserProjects.filter(({ name }) => name === "chromium") : browserProjects,

  // scripts/test-integration owns live servers and teardown; do not reuse them in mock tests.
  webServer: live
    ? undefined
    : {
        command: "pnpm exec vite --host 127.0.0.1 --port 5174 --strictPort",
        url: frontendOrigin,
        // Keep the mocked BFF same-origin so this test does not depend on cross-origin cookie policy.
        env: { VITE_CONFIDENTIAL_BFF_URL: frontendOrigin },
        // Port 5174 is dedicated to Playwright. Reusing a manually started Vite
        // server can serve an older generated route tree and hide newly added routes.
        reuseExistingServer: false,
        timeout: 30_000,
      },
});
