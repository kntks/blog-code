import { expect, fulfillNavigation, test } from "./fixtures";
import { type Page, type Route } from "@playwright/test";
import type { PARBindingMode } from "../src/features/confidential-par/client";

const frontendOrigin = "http://localhost:5174";
const keycloakOrigin = "http://localhost:8080";

type PARState = {
  authenticated: boolean;
  sessionFailures: number;
  expireResource: boolean;
  failBootstrapAfterLogout: boolean;
  mutations: string[];
  loginRequest: { bindingMode: PARBindingMode; simulateMismatch: boolean } | null;
};

async function installMocks(page: Page): Promise<PARState> {
  const state: PARState = {
    authenticated: false,
    loginRequest: null,
    sessionFailures: 0,
    expireResource: false,
    failBootstrapAfterLogout: false,
    mutations: [],
  };

  await page.route(`${frontendOrigin}/api/confidential-par/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET" && path.endsWith("/session")) {
      if (state.sessionFailures > 0) {
        state.sessionFailures--;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: '{"error":"session_unavailable"}',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ csrfToken: "csrf-in-memory", authenticated: state.authenticated }),
      });
      return;
    }
    if (request.method() !== "POST") {
      await route.fulfill({ status: 405, body: "{}" });
      return;
    }

    expect(request.headers()["x-csrf-token"]).toBe("csrf-in-memory");
    expect(request.headers()["cookie"]).toContain("oauth_session=opaque-par-session");
    state.mutations.push(path.split("/").at(-1)!);

    if (path.endsWith("/login")) {
      state.loginRequest = request.postDataJSON() as PARState["loginRequest"];
      if (state.loginRequest?.simulateMismatch) {
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "par_binding_mismatch" }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          authorizationUrl: `${keycloakOrigin}/authorize?client_id=par-client&request_uri=urn%3Aopaque`,
          parBindingMode: state.loginRequest?.bindingMode,
          requestUriExpiresIn: 90,
        }),
      });
      return;
    }
    if (path.endsWith("/refresh")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ csrfToken: "csrf-in-memory", authenticated: true }),
      });
      return;
    }
    if (path.endsWith("/resource")) {
      if (state.expireResource) {
        state.authenticated = false;
        await route.fulfill({
          status: 401,
          contentType: "application/json",
          body: '{"error":"session_expired"}',
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ sub: "demo-user", audience: "dpop-api", resource: "dpop-api" }),
      });
      return;
    }
    if (path.endsWith("/logout")) {
      state.authenticated = false;
      if (state.failBootstrapAfterLogout) state.sessionFailures = 1;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: false }),
      });
      return;
    }
    await route.fulfill({ status: 404, body: "{}" });
  });

  await page.context().addCookies([
    {
      name: "oauth_session",
      value: "opaque-par-session",
      url: frontendOrigin,
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);

  await page.route(`${keycloakOrigin}/authorize**`, async (route: Route) => {
    const authorization = new URL(route.request().url());
    expect(authorization.searchParams.get("request_uri")).toBe("urn:opaque");
    expect(authorization.searchParams.has("code_challenge")).toBe(false);
    state.authenticated = true;
    await fulfillNavigation(route, `${frontendOrigin}/confidential-par?auth=success`);
  });

  return state;
}

for (const mode of ["body", "header", "both"] as const) {
  test(`Confidential PAR ${mode} binding completes login, refresh, resource and logout`, async ({
    page,
  }) => {
    const state = await installMocks(page);
    await page.goto("/confidential-par");
    await expect(page.getByText("未認証です。")).toBeVisible();

    await page.getByLabel("PARのDPoP鍵の紐づけ方式").selectOption(mode);
    await page.getByRole("button", { name: "PARでログイン" }).click();
    await expect(
      page.getByText(
        "PAR認可が完了しました。BFFが紐づけたDPoP鍵を使って認可コードを交換しました。",
      ),
    ).toBeVisible();
    expect(state.loginRequest).toEqual({ bindingMode: mode, simulateMismatch: false });
    await expect(
      page.getByText("認証済みです。OAuthトークンとDPoP秘密鍵はGoサーバーが保持しています。"),
    ).toBeVisible();
    await page.getByRole("button", { name: "トークンを更新" }).click();
    await expect(page.getByRole("button", { name: "保護されたリソースにアクセス" })).toBeEnabled();
    await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
    await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("button", { name: "ログアウト" })).toBeVisible();
    await page.getByRole("button", { name: "ログアウト" }).click();
    await expect(page.getByText("未認証です。")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
    expect(state.mutations).toEqual(["login", "refresh", "resource", "logout"]);
    expect(
      await page.evaluate(() => ({
        local: localStorage.length,
        session: sessionStorage.length,
        cookie: document.cookie,
      })),
    ).toEqual({ local: 0, session: 0, cookie: "" });
  });
}

test("Confidential PAR retries a failed bootstrap", async ({ page }) => {
  const state = await installMocks(page);
  state.sessionFailures = 1;
  await page.goto("/confidential-par");
  await expect(page.getByRole("alert")).toHaveText(
    "セッションを取得できません。接続を再試行してください。",
  );
  await page.getByRole("button", { name: "接続を再試行" }).click();
  await expect(page.getByText("未認証です。")).toBeVisible();
  expect(state.mutations).toEqual([]);
});

test("Confidential PAR clears an expired session without retrying resource access", async ({
  page,
}) => {
  const state = await installMocks(page);
  state.authenticated = true;
  await page.goto("/confidential-par");
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toBeVisible();
  state.expireResource = true;
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByText("未認証です。")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
  expect(state.mutations).toEqual(["resource", "resource"]);
});

test("Confidential PAR stays signed out when post-logout bootstrap fails", async ({ page }) => {
  const state = await installMocks(page);
  state.authenticated = true;
  state.failBootstrapAfterLogout = true;
  await page.goto("/confidential-par");
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toBeVisible();
  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page.getByRole("button", { name: "接続を再試行" })).toBeVisible();
  await expect(page.getByRole("button", { name: "トークンを更新" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
  expect(state.mutations).toEqual(["resource", "logout"]);
});

test("Confidential PAR reports a sanitized combined-key mismatch", async ({ page }) => {
  const state = await installMocks(page);
  await page.goto("/confidential-par");
  await expect(page.getByText("未認証です。")).toBeVisible();

  await page
    .getByLabel("サーバーで生成した別の鍵をPAR Proofに使い、鍵の不一致を再現する。")
    .check();
  await page.getByRole("button", { name: "PARでログイン" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "PARの鍵が一致しません。ボディのサムプリントとDPoP Proofが異なる鍵を指定しています。",
  );
  expect(state.loginRequest).toEqual({ bindingMode: "both", simulateMismatch: true });
  expect(await page.locator("body").innerText()).not.toMatch(
    /par-secret|private-key|thumbprint-value/i,
  );
});
