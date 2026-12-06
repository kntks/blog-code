import { expect, fulfillNavigation, test } from "./fixtures";
import type { Page } from "@playwright/test";
import * as jose from "jose";
import { createTraceEvent, type TraceEvent, type TraceScenario } from "../src/features/trace/trace";

const fakeCredential = "hidden-secret";
const origin = "http://localhost:5174";
const issuer = "http://localhost:8080/realms/myrealm";
const resource = "http://localhost:8082/users/me";
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "Authorization, DPoP, Content-Type",
  "Access-Control-Expose-Headers": "DPoP-Nonce, WWW-Authenticate",
};

function event(scenario: TraceScenario, protocolStep: string): TraceEvent {
  return createTraceEvent({
    actor: scenario === "public" ? "browser" : "client-server",
    scenario,
    protocolStep,
    request: { method: "POST" },
    response: { status: 200 },
    jwt: { header: { alg: "RS256" }, payload: { aud: "dpop-api", cnf: { jkt: "bound-key" } } },
    jwkThumbprint: "bound-key",
    cnfJkt: "bound-key",
    ath: "visible-token-hash",
    validationResult: { status: "success" },
    rfcSection: "RFC 9449 §7",
  });
}

async function mockBFF(page: Page, scenario: "confidential" | "confidential-par") {
  const traces = [event(scenario, "token_exchange")];
  // Defense-in-depth: even an unsanitized BFF snapshot is masked before display.
  traces[0]!.request = {
    Authorization: "DPoP hidden-access",
    Cookie: "hidden-cookie",
    client_secret: fakeCredential,
    jwk: { d: "hidden-private-key" },
  };
  await page.route(`${origin}/api/${scenario}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith("/resource")) {
      const selection = request.postDataJSON() as { nonceEnabled?: boolean };
      expect(selection.nonceEnabled).toBe(false);
      expect(request.headers()["x-csrf-token"]).toBe("csrf-only-in-memory");
      const trace = event(scenario, "resource_request");
      trace.request = {
        endpoint: "http://localhost:8082/users/me-without-nonce",
        nonceEnabled: false,
      };
      traces.push(trace);
      await route.fulfill({ json: { resource: "dpop-api", traces } });
    } else {
      await route.fulfill({
        json: { csrfToken: "csrf-only-in-memory", authenticated: true, traces },
      });
    }
  });
}

async function mockPublic(page: Page) {
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
  const jwk = {
    ...(await jose.exportJWK(publicKey)),
    kid: "learning-key",
    alg: "RS256",
    use: "sig",
  };
  let nonce = "";
  await page.route(`${issuer}/protocol/openid-connect/auth**`, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    nonce = params.get("nonce")!;
    const callback = new URL(params.get("redirect_uri")!);
    callback.searchParams.set("state", params.get("state")!);
    callback.searchParams.set("code", "hidden-code");
    await fulfillNavigation(route, callback.toString());
  });
  await page.route(`${issuer}/protocol/openid-connect/certs`, (route) =>
    route.fulfill({ headers: cors, json: { keys: [jwk] } }),
  );
  await page.route(`${issuer}/protocol/openid-connect/token`, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const proof = jose.decodeProtectedHeader(route.request().headers().dpop!);
    const jkt = await jose.calculateJwkThumbprint(proof.jwk!);
    const token = (claims: jose.JWTPayload) =>
      new jose.SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "learning-key" })
        .setIssuer(issuer)
        .setSubject("learning-user")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    await route.fulfill({
      headers: cors,
      json: {
        access_token: await token({
          aud: "dpop-api",
          cnf: { jkt },
          access_token: "hidden-payload-token",
        }),
        id_token: await token({ aud: "myapp", nonce }),
        refresh_token: "hidden-refresh",
        token_type: "DPoP",
        expires_in: 60,
      },
    });
  });
  let firstJTI = "";
  await page.route(`${resource}**`, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const request = route.request();
    const header = jose.decodeProtectedHeader(request.headers().dpop!);
    const key = await jose.importJWK(header.jwk!, "ES256");
    const { payload } = await jose.jwtVerify(request.headers().dpop!, key);
    expect(payload.htm).toBe("GET");
    expect(payload.htu).toBe(request.url());
    expect(request.headers().cookie).toBeUndefined();
    if (request.url().endsWith("without-nonce")) {
      await route.fulfill({ headers: cors, json: { resource: "dpop-api" } });
    } else if (!firstJTI) {
      firstJTI = payload.jti!;
      await route.fulfill({
        status: 401,
        headers: {
          ...cors,
          "WWW-Authenticate": 'DPoP error="use_dpop_nonce"',
          "DPoP-Nonce": "learning-nonce",
        },
        body: "challenge",
      });
    } else {
      expect(payload.jti).not.toBe(firstJTI);
      expect(payload.nonce).toBe("learning-nonce");
      await route.fulfill({
        headers: { ...cors, "DPoP-Nonce": "rotated-nonce" },
        json: { resource: "dpop-api" },
      });
    }
  });
}

test("root compares all three scenarios and documents the nonce limitation", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "シナリオの比較" })).toBeVisible();
  await expect(page.getByRole("table")).toContainText("client_secret_basic");
  await expect(page.getByLabel("Resource Serverのnonce検証")).toBeChecked();
  await expect(page.getByText(/Keycloak 26.7.3はAuthorization Server/)).toBeVisible();
  await expect(page.getByText(/このlocalhostデモはHTTP/)).toBeVisible();
  await page.getByLabel("Resource Serverのnonce検証").uncheck();
  await page.getByRole("link", { name: "Public Clientを開く", exact: true }).click();
  await expect(page.getByLabel("Resource Serverのnonce検証")).not.toBeChecked();
  await page.reload();
  await expect(page.getByLabel("Resource Serverのnonce検証")).toBeChecked();
});

for (const scenario of ["confidential", "confidential-par"] as const) {
  test(`${scenario} shows safe claims, binding, RFC links and nonce-off traces`, async ({
    page,
  }) => {
    await mockBFF(page, scenario);
    await page.goto(`/${scenario}`);
    const timeline = page.getByRole("region", { name: "プロトコルの履歴" });
    await expect(timeline).toContainText("トークン交換");
    await expect(timeline).toContainText("鍵の紐づけが一致しています");
    await expect(timeline.getByRole("link", { name: "RFC 9449 §7" })).toHaveAttribute(
      "href",
      "https://www.rfc-editor.org/rfc/rfc9449.html#section-7",
    );
    await timeline.getByText("機密情報をマスクしたリクエストとレスポンス", { exact: true }).click();
    await timeline.getByText("デコードしたJWTヘッダーとペイロード", { exact: true }).click();
    await expect(timeline).toContainText("[REDACTED]");
    await expect(timeline).toContainText('"alg": "RS256"');
    await expect(timeline).not.toContainText(
      /hidden-access|hidden-cookie|hidden-secret|hidden-private-key/,
    );
    await page.getByLabel("Resource Serverのnonce検証").uncheck();
    await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
    await expect(timeline).toContainText("リソースへのリクエスト");
    await timeline
      .getByText("機密情報をマスクしたリクエストとレスポンス", { exact: true })
      .last()
      .click();
    await expect(timeline).toContainText("/users/me-without-nonce");
    await expect(timeline).not.toContainText("csrf-only-in-memory");
    await page.clock.install();
    await page.clock.fastForward(30 * 60 * 1000 + 1000);
    await expect(timeline).toContainText("プロトコルの履歴はまだありません。");
  });
}

test("public callback, nonce retry and nonce-off access produce a sanitized timeline", async ({
  page,
}) => {
  await mockPublic(page);
  await page.goto("/public");
  await page.getByRole("button", { name: "Keycloakでログイン" }).click();
  await expect(page.getByText("認証済みのsubject:")).toBeVisible();
  const timeline = page.getByRole("region", { name: "プロトコルの履歴" });
  await expect(timeline).toContainText("トークン交換");
  await expect(timeline).toContainText("鍵の紐づけが一致しています");
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(timeline).toContainText("nonceチャレンジ");
  await expect(timeline).toContainText("リソースへのリクエスト");
  await expect(timeline.getByRole("link", { name: "RFC 9449 §9" })).toBeVisible();
  await page.getByLabel("Resource Serverのnonce検証").uncheck();
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(timeline.getByText("リソースへのリクエスト", { exact: true })).toHaveCount(2);
  for (const summary of await timeline
    .getByText("機密情報をマスクしたリクエストとレスポンス", { exact: true })
    .all())
    await summary.click();
  for (const summary of await timeline
    .getByText("デコードしたJWTヘッダーとペイロード", { exact: true })
    .all())
    await summary.click();
  await expect(timeline).toContainText("/users/me-without-nonce");
  await expect(timeline).toContainText("[REDACTED]");
  await expect(timeline).not.toContainText(
    /hidden-payload-token|hidden-refresh|hidden-code|learning-nonce/,
  );
  await page.getByRole("button", { name: "ログアウトしてブラウザーの状態を削除" }).click();
  await expect(timeline).toContainText("ログアウト");
});

test("public callback errors keep the learning view available", async ({ page }) => {
  await page.goto("/public/callback");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("region", { name: "プロトコルの履歴" })).toContainText(
    "プロトコルの履歴はまだありません。",
  );
  await expect(page.getByLabel("Resource Serverのnonce検証")).toBeChecked();
});
