import * as jose from "jose";
import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const issuer = "http://localhost:8080/realms/myrealm";
const profile = process.env.DPOP_LIVE_PROFILE;
const username = process.env.TF_VAR_demo_user_username ?? "myuser";
const password = process.env.TF_VAR_demo_user_password;
if (!password) throw new Error("Live integration requires the local demo password");

async function login(page: Page, button: string): Promise<void> {
  await page.getByRole("button", { name: button, exact: true }).click();
  await page.locator("#username").fill(username);
  await page.locator("#password").fill(password!);
  await page.locator("#kc-login").click();
  await expect(page).toHaveURL(/localhost:5173\/(public|confidential)/);
}

async function failure(page: Page, id: string): Promise<void> {
  await page.getByLabel("失敗ケース", { exact: true }).selectOption(id);
  await page.getByRole("button", { name: "失敗ケースを実行", exact: true }).click();
  await expect(page.getByRole("region", { name: "失敗ケースの結果" })).toContainText(
    "期待どおりの結果を確認しました",
  );
}

async function normalAccess(page: Page): Promise<void> {
  await page.getByRole("button", { name: "保護されたリソースにアクセス", exact: true }).click();
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toContainText(
    '"resource": "dpop-api"',
  );
  const timeline = page.getByRole("region", { name: "プロトコルの履歴" });
  await expect(
    timeline.getByText("鍵の紐づけが一致しています", { exact: true }).first(),
  ).toBeVisible();
  await expect(
    timeline.getByRole("link", { name: "RFC 9449 §9", exact: true }).first(),
  ).toBeVisible();
}

if (profile === "confidential") {
  test("live Public login, bound tokens, refresh, nonce, failures and logout", async ({ page }) => {
    const checks: Promise<boolean>[] = [];
    const statuses: number[] = [];
    page.on("response", (response) => {
      if (response.url().startsWith("http://localhost:8082/users/me"))
        statuses.push(response.status());
      if (
        response.url() === `${issuer}/protocol/openid-connect/token` &&
        response.request().method() === "POST"
      ) {
        checks.push(
          (async () => {
            if (response.status() !== 200) return false;
            const result = (await response.json()) as Record<string, unknown>;
            const proof = response.request().headers().dpop;
            const header = jose.decodeProtectedHeader(proof);
            if (!header.jwk) return false;
            const key = await jose.importJWK(header.jwk, "ES256");
            await jose.jwtVerify(proof, key, { algorithms: ["ES256"], typ: "dpop+jwt" });
            const token = jose.decodeJwt(result.access_token as string);
            const audience = Array.isArray(token.aud) ? token.aud : [token.aud];
            const cnf = token.cnf as { jkt?: string } | undefined;
            return (
              result.token_type === "DPoP" &&
              Number(result.expires_in) >= 55 &&
              Number(result.expires_in) <= 65 &&
              audience.includes("dpop-api") &&
              cnf?.jkt === (await jose.calculateJwkThumbprint(header.jwk))
            );
          })().catch(() => false),
        );
      }
    });
    await page.goto("/public");
    await login(page, "Keycloakでログイン");
    await expect(page.getByText("認証済みのsubject:")).toBeVisible();
    await normalAccess(page);
    expect(statuses.includes(401) && statuses.includes(200)).toBe(true);
    await page.getByRole("button", { name: "トークンを更新", exact: true }).click();
    await expect(page.getByRole("button", { name: "トークンを更新", exact: true })).toBeEnabled();
    await expect.poll(() => checks.length).toBe(2);
    expect((await Promise.all(checks)).every(Boolean)).toBe(true);
    for (const id of [
      "wrong-key",
      "reused-proof",
      "wrong-ath",
      "bearer",
      "stale-nonce",
      "nonce-retry",
    ])
      await failure(page, id);
    await page
      .getByRole("button", { name: "ログアウトしてブラウザーの状態を削除", exact: true })
      .click();
    await expect(page.getByText("未認証です。")).toBeVisible();
    const storesCleared = await page.evaluate(() => sessionStorage.length === 0);
    expect(storesCleared).toBe(true);
  });

  test("live Keycloak rejects code exchange with a different DPoP key", async ({ page }) => {
    const key = await jose.generateKeyPair("ES256");
    const jwk = await jose.exportJWK(key.publicKey);
    let rejected = false;
    await page.route(`${issuer}/protocol/openid-connect/token`, async (route) => {
      if (route.request().method() !== "POST") {
        await route.continue();
        return;
      }
      const proof = await new jose.SignJWT({
        jti: crypto.randomUUID(),
        htm: "POST",
        htu: `${issuer}/protocol/openid-connect/token`,
      })
        .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk })
        .setIssuedAt()
        .sign(key.privateKey);
      // Only this negative test replaces the outbound Proof; the AS is real.
      const response = await route.fetch({
        headers: { ...route.request().headers(), dpop: proof },
      });
      rejected = response.status() >= 400 && response.status() < 500;
      await route.fulfill({ response });
    });
    await page.goto("/public");
    await login(page, "Keycloakでログイン");
    await expect(page.getByRole("alert")).toBeVisible();
    expect(rejected).toBe(true);
    await expect(
      page.getByRole("button", { name: "保護されたリソースにアクセス", exact: true }),
    ).toHaveCount(0);
  });
  test("live Public refresh rejects a different DPoP key", async ({ page }) => {
    const key = await jose.generateKeyPair("ES256");
    const jwk = await jose.exportJWK(key.publicKey);
    let rejected = false;
    await page.route(`${issuer}/protocol/openid-connect/token`, async (route) => {
      const form = new URLSearchParams(route.request().postData() ?? "");
      if (form.get("grant_type") !== "refresh_token") {
        await route.continue();
        return;
      }
      const proof = await new jose.SignJWT({
        jti: crypto.randomUUID(),
        htm: "POST",
        htu: `${issuer}/protocol/openid-connect/token`,
      })
        .setProtectedHeader({ typ: "dpop+jwt", alg: "ES256", jwk })
        .setIssuedAt()
        .sign(key.privateKey);
      const response = await route.fetch({
        headers: { ...route.request().headers(), dpop: proof },
      });
      rejected = response.status() >= 400 && response.status() < 500;
      await route.fulfill({ response });
    });
    await page.goto("/public");
    await login(page, "Keycloakでログイン");
    await expect(page.getByText("認証済みのsubject:")).toBeVisible();
    await page.getByRole("button", { name: "トークンを更新", exact: true }).click();
    await expect(page.getByRole("alert")).toBeVisible();
    expect(rejected).toBe(true);
  });
}

const modes = profile === "confidential-par" ? ["body", "header", "both"] : ["confidential"];
for (const mode of modes) {
  test(`live ${profile} ${mode}: login, refresh, nonce, failures and logout`, async ({ page }) => {
    const par = profile === "confidential-par";
    await page.goto(par ? "/confidential-par" : "/confidential");
    await expect(page.getByText("未認証です。")).toBeVisible();
    if (par) await page.getByLabel("PARのDPoP鍵の紐づけ方式").selectOption(mode);
    await login(page, par ? "PARでログイン" : "Keycloakでログイン");
    await expect(page.getByText(/^認証済みです。OAuthトークン/)).toBeVisible();
    const cookies = await page.context().cookies("http://localhost:8081");
    expect(cookies.some((cookie) => cookie.httpOnly && cookie.sameSite === "Lax")).toBe(true);
    await normalAccess(page);
    await page.getByRole("button", { name: "トークンを更新", exact: true }).click();
    await expect(page.getByRole("button", { name: "トークンを更新", exact: true })).toBeEnabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
    await normalAccess(page);
    for (const id of ["wrong-key", "reused-proof", "wrong-htu", "bearer", "nonce-retry"])
      await failure(page, id);
    await page.getByRole("button", { name: "ログアウト", exact: true }).click();
    await expect(page.getByText("未認証です。")).toBeVisible();
    if (par && mode === "both") await failure(page, "par-mismatch");
  });
}
