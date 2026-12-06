import { expect, fulfillNavigation, test } from "./fixtures";
import type { Page } from "@playwright/test";
import * as jose from "jose";
import { failureResult, resourceCases } from "../src/features/lab/cases";
import { createTraceEvent } from "../src/features/trace/trace";

const fakeCredential = "private-client-secret";
const origin = "http://localhost:5174";
const issuer = "http://localhost:8080/realms/myrealm";
const resource = "http://localhost:8082/users/me";
const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "Authorization, DPoP, Content-Type",
  "Access-Control-Expose-Headers": "DPoP-Nonce, WWW-Authenticate",
};

async function mockPublic(page: Page) {
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256");
  const jwk = { ...(await jose.exportJWK(publicKey)), kid: "lab-key", alg: "RS256", use: "sig" };
  let nonce = "";
  let access = "";
  let expectedKey = "";
  await page.route(`${issuer}/protocol/openid-connect/auth**`, async (route) => {
    const params = new URL(route.request().url()).searchParams;
    nonce = params.get("nonce")!;
    const callback = new URL(params.get("redirect_uri")!);
    callback.searchParams.set("state", params.get("state")!);
    callback.searchParams.set("code", "private-lab-code");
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
    expectedKey = await jose.calculateJwkThumbprint(proof.jwk!);
    const sign = (claims: jose.JWTPayload) =>
      new jose.SignJWT(claims)
        .setProtectedHeader({ alg: "RS256", kid: "lab-key" })
        .setIssuer(issuer)
        .setSubject("lab-user")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
    access = await sign({ aud: "dpop-api", cnf: { jkt: expectedKey } });
    await route.fulfill({
      headers: cors,
      json: {
        access_token: access,
        id_token: await sign({ aud: "myapp", nonce }),
        token_type: "DPoP",
        refresh_token: "private-lab-refresh",
        expires_in: 60,
      },
    });
  });
  const used = new Set<string>();
  let currentNonce = "";
  let counter = 0;
  await page.route(`${resource}**`, async (route) => {
    const request = route.request();
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: cors });
      return;
    }
    const compact = request.headers().dpop!;
    const header = jose.decodeProtectedHeader(compact);
    expect(header.jwk).not.toHaveProperty("d");
    const { payload } = await jose.jwtVerify(compact, await jose.importJWK(header.jwk!, "ES256"));
    expect(request.headers().cookie).toBeUndefined();
    const reject = (error: string, nextNonce = "") =>
      route.fulfill({
        status: 401,
        headers: {
          ...cors,
          "WWW-Authenticate": `DPoP error="${error}"`,
          ...(nextNonce ? { "DPoP-Nonce": nextNonce } : {}),
        },
        body: "private-server-diagnostic",
      });
    if (request.headers().authorization === `Bearer ${access}`) {
      await reject("invalid_token");
      return;
    }
    expect(request.headers().authorization).toBe(`DPoP ${access}`);
    const ath = jose.base64url.encode(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(access))),
    );
    if (
      (await jose.calculateJwkThumbprint(header.jwk!)) !== expectedKey ||
      payload.htm !== "GET" ||
      payload.htu !== request.url() ||
      payload.ath !== ath ||
      Number(payload.iat) < Date.now() / 1000 - 300 ||
      used.has(payload.jti!)
    ) {
      await reject("invalid_dpop_proof");
      return;
    }
    used.add(payload.jti!);
    if (!request.url().endsWith("without-nonce")) {
      if (!currentNonce || payload.nonce !== currentNonce) {
        currentNonce = `private-server-nonce-${++counter}`;
        await reject("use_dpop_nonce", currentNonce);
        return;
      }
      currentNonce = `private-server-nonce-${++counter}`;
      await route.fulfill({
        headers: { ...cors, "DPoP-Nonce": currentNonce },
        json: { resource: "dpop-api" },
      });
    } else await route.fulfill({ headers: cors, json: { resource: "dpop-api" } });
  });
}

for (const spec of resourceCases) {
  test(`Public lab reproduces ${spec.id}`, async ({ page }) => {
    await mockPublic(page);
    await page.goto("/public");
    await page.getByRole("button", { name: "Keycloakでログイン" }).click();
    await expect(page.getByText("認証済みのsubject:")).toBeVisible();
    await page.getByLabel("失敗ケース", { exact: true }).selectOption(spec.id);
    await page.getByRole("button", { name: "失敗ケースを実行" }).click();
    const result = page.getByRole("region", { name: "失敗ケースの結果" });
    await expect(result).toContainText("期待どおりの結果を確認しました");
    for (const [index, status] of spec.statuses.entries())
      await expect(result).toContainText(
        `ステップ ${index + 1}: HTTP ${status}${spec.errors[index] ? ` ${spec.errors[index]}` : ""}`,
      );
    const timeline = page.getByRole("region", { name: "プロトコルの履歴" });
    await expect(
      timeline.getByRole("heading", { name: "失敗ケースの検証", exact: true }),
    ).toHaveCount(spec.statuses.length);
    const inspection =
      spec.id === "nonce-retry"
        ? "再試行には新しく署名したProofとチャレンジで受け取ったnonceを使っています"
        : spec.id === "missing-nonce"
          ? "最初のProofにResource Serverのnonceがありません"
          : spec.inspection;
    await expect(timeline).toContainText(inspection);
    if (spec.id === "wrong-key")
      await expect(timeline).toContainText("鍵の紐づけが一致していません");
    for (const summary of await timeline
      .getByText("機密情報をマスクしたリクエストとレスポンス", { exact: true })
      .all())
      await summary.click();
    for (const summary of await timeline
      .getByText("デコードしたJWTヘッダーとペイロード", { exact: true })
      .all())
      await summary.click();
    await expect(timeline).toContainText(spec.mutation);
    await expect(timeline).not.toContainText(
      /private-server-nonce-|private-server-diagnostic|private-lab-refresh|private-lab-code/,
    );
  });
}

for (const scenario of ["confidential", "confidential-par"] as const) {
  for (const spec of resourceCases) {
    test(`${scenario} lab selects ${spec.id} and displays safe protocol results`, async ({
      page,
    }) => {
      await page.route(`${origin}/api/${scenario}/**`, async (route) => {
        const request = route.request();
        if (request.method() === "GET") {
          await route.fulfill({
            json: { csrfToken: "csrf-private", authenticated: true, traces: [] },
          });
          return;
        }
        expect(request.postDataJSON()).toEqual({ failureCase: spec.id });
        expect(request.headers()["x-csrf-token"]).toBe("csrf-private");
        const responses = spec.statuses.map((status, index) => ({
          status,
          error: spec.errors[index],
          nonceIssued: spec.nonce,
        }));
        const trace = createTraceEvent({
          actor: "client-server",
          scenario,
          protocolStep: "failure_lab",
          request: { failureCase: spec.id, mutation: spec.mutation },
          response: responses.at(-1),
          validationResult: { status: "rejected", reason: spec.inspection },
          rfcSection: `RFC 9449 §${spec.rfc}`,
        });
        trace.request.client_secret = fakeCredential;
        await route.fulfill({ json: { ...failureResult(spec.id, responses), traces: [trace] } });
      });
      await page.goto(`/${scenario}`);
      await expect(page.getByRole("button", { name: "失敗ケースを実行" })).toBeEnabled();
      await page.getByLabel("失敗ケース", { exact: true }).selectOption(spec.id);
      await page.getByRole("button", { name: "失敗ケースを実行" }).click();
      const result = page.getByRole("region", { name: "失敗ケースの結果" });
      await expect(result).toContainText("期待どおりの結果を確認しました");
      for (const [index, status] of spec.statuses.entries())
        await expect(result).toContainText(`ステップ ${index + 1}: HTTP ${status}`);
      const timeline = page.getByRole("region", { name: "プロトコルの履歴" });
      await expect(timeline).toContainText(spec.inspection);
      await timeline
        .getByText("機密情報をマスクしたリクエストとレスポンス", { exact: true })
        .click();
      await expect(timeline).not.toContainText(/private-client-secret|csrf-private/);
      await expect(timeline).toContainText("[REDACTED]");
    });
  }
}

test("PAR mismatch reuses login handling and shows local rejection", async ({ page }) => {
  let attempted = false;
  await page.route(`${origin}/api/confidential-par/**`, async (route) => {
    if (route.request().method() === "POST") {
      expect(route.request().postDataJSON()).toEqual({
        bindingMode: "both",
        simulateMismatch: true,
      });
      attempted = true;
      await route.fulfill({ status: 400, json: { error: "par_binding_mismatch" } });
    } else {
      const trace = createTraceEvent({
        actor: "client-server",
        scenario: "confidential-par",
        protocolStep: "pushed_authorization_request",
        validationResult: { status: "rejected", reason: "body and proof keys differ" },
        rfcSection: "RFC 9449 §10.1",
      });
      await route.fulfill({
        json: { csrfToken: "csrf-private", authenticated: false, traces: attempted ? [trace] : [] },
      });
    }
  });
  await page.goto("/confidential-par");
  await expect(page.getByText("未認証です。")).toBeVisible();
  await page.getByLabel("失敗ケース", { exact: true }).selectOption("par-mismatch");
  await page.getByRole("button", { name: "失敗ケースを実行" }).click();
  await expect(page.getByRole("region", { name: "失敗ケースの結果" })).toContainText(
    "HTTP 400 par_binding_mismatch",
  );
  await expect(page.getByRole("region", { name: "プロトコルの履歴" })).toContainText(
    "ボディとProofの鍵が一致していません",
  );
});

test("unexpected protocol success is not reported as an intended failure", async ({ page }) => {
  await page.route(`${origin}/api/confidential/**`, (route) =>
    route.fulfill({
      json:
        route.request().method() === "GET"
          ? { csrfToken: "csrf-private", authenticated: true, traces: [] }
          : {
              case: "wrong-key",
              matched: false,
              responses: [{ status: 200, error: "", nonceIssued: false }],
              traces: [],
            },
    }),
  );
  await page.goto("/confidential");
  await expect(page.getByRole("button", { name: "失敗ケースを実行" })).toBeEnabled();
  await page.getByRole("button", { name: "失敗ケースを実行" }).click();
  await expect(page.getByRole("region", { name: "失敗ケースの結果" })).toContainText(
    "想定外の結果です",
  );
});
