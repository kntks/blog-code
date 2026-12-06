import { expect, fulfillNavigation, test } from "./fixtures";
import { type Page, type Route } from "@playwright/test";

const keycloakOrigin = "http://localhost:8080";
const frontendOrigin = "http://localhost:5174";
const bffOrigin = frontendOrigin;
const corsHeaders = {
  "Access-Control-Allow-Origin": frontendOrigin,
  "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-CSRF-Token",
  Vary: "Origin",
};

type BffState = {
  authenticated: boolean;
  cookieCounter: number;
  apiCalls: string[];
  authorization: URL | null;
};

async function installBff(page: Page): Promise<BffState> {
  // Seed before navigation so the mock does not depend on Set-Cookie handling of intercepted responses.
  await page.context().addCookies([
    {
      name: "oauth_session",
      value: "opaque-session-1",
      url: bffOrigin,
      httpOnly: true,
      sameSite: "Lax",
      secure: false,
    },
  ]);

  const state: BffState = {
    authenticated: false,
    cookieCounter: 1,
    apiCalls: [],
    authorization: null,
  };

  await page.route(`${bffOrigin}/api/confidential/**`, async (route) => {
    const request = route.request();
    const method = request.method();
    // Request.headers() omits sensitive headers such as Cookie in some browsers.
    const headers = await request.allHeaders();
    if (method !== "GET") expect(headers.origin).toBe(frontendOrigin);

    if (method === "OPTIONS") {
      expect(headers["access-control-request-headers"]?.toLowerCase()).toContain("x-csrf-token");
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }

    if (method === "GET") {
      const cookie = headers.cookie ?? "";
      let setCookie: string | undefined;
      if (!cookie.includes("oauth_session=")) {
        state.cookieCounter += 1;
        const value = `opaque-session-${state.cookieCounter}`;
        setCookie = `oauth_session=${value}; Path=/; Max-Age=1800; HttpOnly; SameSite=Lax`;
        // The BFF is mocked; seed its browser-managed cookie deterministically across engines.
        await page.context().addCookies([
          {
            name: "oauth_session",
            value,
            url: bffOrigin,
            httpOnly: true,
            sameSite: "Lax",
            secure: false,
          },
        ]);
      }
      await route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          ...(setCookie ? { "Set-Cookie": setCookie } : {}),
        },
        body: JSON.stringify({
          csrfToken: "csrf-token-held-in-memory",
          authenticated: state.authenticated,
          traces: [],
          ...(state.authenticated
            ? { accessTokenExpiresAt: new Date(Date.now() + 60_000).toISOString() }
            : {}),
        }),
      });
      return;
    }

    expect(method).toBe("POST");
    expect(headers["x-csrf-token"]).toBe("csrf-token-held-in-memory");
    state.apiCalls.push(new URL(request.url()).pathname);

    const endpoint = new URL(request.url()).pathname.split("/").at(-1);
    if (endpoint === "login") {
      const authorization = new URL(
        `${keycloakOrigin}/realms/myrealm/protocol/openid-connect/auth`,
      );
      authorization.searchParams.set("client_id", "myapp-confidential");
      authorization.searchParams.set("response_type", "code");
      authorization.searchParams.set("scope", "openid profile email");
      authorization.searchParams.set("redirect_uri", `${bffOrigin}/callback`);
      authorization.searchParams.set("state", "server-generated-state");
      authorization.searchParams.set("nonce", "server-generated-nonce");
      authorization.searchParams.set("code_challenge", "server-generated-pkce-challenge");
      authorization.searchParams.set("code_challenge_method", "S256");
      authorization.searchParams.set("dpop_jkt", "server-generated-thumbprint");
      state.authorization = authorization;
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ authorizationUrl: authorization.toString() }),
      });
      return;
    }
    if (endpoint === "refresh") {
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          csrfToken: "csrf-token-held-in-memory",
          authenticated: true,
          traces: [],
          accessTokenExpiresAt: new Date(Date.now() + 120_000).toISOString(),
        }),
      });
      return;
    }
    if (endpoint === "resource") {
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ sub: "demo-user", audience: "dpop-api", resource: "dpop-api" }),
      });
      return;
    }
    if (endpoint === "logout") {
      state.authenticated = false;
      await route.fulfill({
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "Set-Cookie": "oauth_session=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
        },
        body: JSON.stringify({ authenticated: false }),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: corsHeaders, body: "{}" });
  });

  await page.route(
    `${keycloakOrigin}/realms/myrealm/protocol/openid-connect/auth**`,
    async (route: Route) => {
      const authorization = new URL(route.request().url());
      expect(authorization.searchParams.get("client_id")).toBe("myapp-confidential");
      expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
      expect(authorization.searchParams.get("dpop_jkt")).toBe("server-generated-thumbprint");
      state.authorization = authorization;
      const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "");
      callback.searchParams.set("code", "one-time-authorization-code");
      callback.searchParams.set("state", authorization.searchParams.get("state") ?? "");
      await fulfillNavigation(route, callback.toString());
    },
  );

  await page.route(`${bffOrigin}/callback**`, async (route) => {
    state.authenticated = true;
    await fulfillNavigation(route, `${frontendOrigin}/confidential?auth=success`);
  });

  return state;
}

test("Confidential BFF keeps tokens and DPoP key off the browser and protects state-changing calls", async ({
  page,
}) => {
  const bff = await installBff(page);
  await page.goto("/confidential");
  await expect(page.getByText("未認証です。")).toBeVisible();
  const sessionCookie = (await page.context().cookies(bffOrigin)).find(
    (cookie) => cookie.name === "oauth_session",
  );
  expect(sessionCookie).toMatchObject({ httpOnly: true, sameSite: "Lax", secure: false });
  expect(await page.evaluate(() => document.cookie)).not.toContain("oauth_session");

  await page.getByRole("button", { name: "Keycloakでログイン" }).click();
  await expect(
    page.getByText("認証済みです。OAuthトークンとDPoP秘密鍵はGoサーバーが保持しています。"),
  ).toBeVisible();
  expect(bff.authorization?.searchParams.get("state")).toBe("server-generated-state");
  expect(bff.authorization?.searchParams.get("code_challenge")).toBe(
    "server-generated-pkce-challenge",
  );

  expect(await page.evaluate(() => document.cookie)).not.toContain("oauth_session");
  expect(
    await page.evaluate(() => ({ local: localStorage.length, session: sessionStorage.length })),
  ).toEqual({ local: 0, session: 0 });
  expect(await page.locator("body").innerText()).not.toMatch(
    /client-secret|access-token|refresh-token|private-key/i,
  );

  // Unlike the Public Client, a reload keeps the server-owned BFF session.
  await page.reload();
  await expect(page.getByRole("button", { name: "トークンを更新" })).toBeVisible();

  await page.getByRole("button", { name: "トークンを更新" }).click();
  await expect(
    page.getByText("認証済みです。OAuthトークンとDPoP秘密鍵はGoサーバーが保持しています。"),
  ).toBeVisible();
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByText('"resource": "dpop-api"')).toBeVisible();
  expect(bff.apiCalls).toContain("/api/confidential/refresh");
  expect(bff.apiCalls).toContain("/api/confidential/resource");

  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page.getByText("未認証です。")).toBeVisible();
  await expect(page.getByRole("button", { name: "Keycloakでログイン" })).toBeVisible();
  expect(bff.apiCalls).toContain("/api/confidential/logout");
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
});

// These tests exercise the browser/BFF boundary with mocked responses. The Go
// contract tests verify cryptography, nonce retry, CSRF, and TTL server-side.
test("Confidential bootstrap failure can be retried and concurrent mounts share one request", async ({
  page,
}) => {
  await installBff(page);
  let bootstraps = 0;
  await page.route(`${bffOrigin}/api/confidential/session`, async (route) => {
    bootstraps += 1;
    if (bootstraps === 1) {
      await route.fulfill({ status: 503, json: { error: "session_unavailable" } });
    } else {
      await route.fallback();
    }
  });
  await page.goto("/confidential");
  await expect(page.getByRole("alert")).toHaveText(
    "セッションを取得できません。接続を再試行してください。",
  );
  await expect(page.getByRole("button", { name: "接続を再試行" })).toBeEnabled();
  expect(bootstraps).toBe(1);
  await page.getByRole("button", { name: "接続を再試行" }).click();
  await expect(page.getByText("未認証です。")).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(bootstraps).toBe(2);
});

test("Confidential session expiry clears resource state without retrying the mutation", async ({
  page,
}) => {
  const state = await installBff(page);
  state.authenticated = true;
  await page.goto("/confidential");
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByText('"resource": "dpop-api"')).toBeVisible();
  let calls = 0;
  await page.route(`${bffOrigin}/api/confidential/resource`, async (route) => {
    expect((await route.request().allHeaders())["x-csrf-token"]).toBe("csrf-token-held-in-memory");
    calls += 1;
    state.authenticated = false;
    await route.fulfill({ status: 401, json: { error: "session_expired" } });
  });
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "セッションの有効期限が切れました。再ログインしてください。",
  );
  await expect(page.getByText("未認証です。")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Keycloakでログイン" })).toBeEnabled();
  expect(calls).toBe(1);
});

test("Confidential action progress disables mutations and recovers after an upstream failure", async ({
  page,
}) => {
  const state = await installBff(page);
  state.authenticated = true;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${bffOrigin}/api/confidential/refresh`, async (route) => {
    await gate;
    await route.fulfill({ status: 502, json: { error: "refresh_failed" } });
  });
  await page.goto("/confidential");
  await page.getByRole("button", { name: "トークンを更新" }).click();
  await expect(
    page.getByRole("status").filter({ hasText: "Goサーバーでトークンを更新しています" }),
  ).toBeVisible();
  for (const name of ["トークンを更新", "保護されたリソースにアクセス", "ログアウト"]) {
    await expect(page.getByRole("button", { name })).toBeDisabled();
  }
  release();
  await expect(page.getByRole("alert")).toHaveText("トークンの更新に失敗しました。");
  for (const name of ["トークンを更新", "保護されたリソースにアクセス", "ログアウト"]) {
    await expect(page.getByRole("button", { name })).toBeEnabled();
  }
});

test("Confidential callback failure is recoverable and removed from the URL", async ({ page }) => {
  const state = await installBff(page);
  await page.goto("/confidential?auth=failed");
  await expect(page.getByRole("alert")).toHaveText(
    "ログインを完了できませんでした。もう一度お試しください。",
  );
  await expect(page.getByRole("button", { name: "Keycloakでログイン" })).toBeEnabled();
  await expect(page).toHaveURL(`${frontendOrigin}/confidential`);
  expect(state.apiCalls).toEqual([]);
});

test("Confidential logout stays locally signed out if replacement bootstrap fails", async ({
  page,
}) => {
  const state = await installBff(page);
  state.authenticated = true;
  await page.goto("/confidential");
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByText('"resource": "dpop-api"')).toBeVisible();
  await page.route(`${bffOrigin}/api/confidential/session`, async (route) => {
    if (state.authenticated) await route.fallback();
    else await route.fulfill({ status: 503, json: { error: "session_unavailable" } });
  });
  await page.getByRole("button", { name: "ログアウト" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "セッションを取得できません。接続を再試行してください。",
  );
  await expect(page.getByRole("button", { name: "接続を再試行" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "トークンを更新" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
});
