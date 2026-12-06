import { expect, fulfillNavigation, test } from "./fixtures";
import { type Page, type Route } from "@playwright/test";
import * as jose from "jose";

const issuer = "http://localhost:8080/realms/myrealm";
const tokenEndpoint = `${issuer}/protocol/openid-connect/token`;
const resourceUrl = "http://localhost:8082/users/me";
const origin = "http://localhost:5174";
const clientId = "myapp";
const corsHeaders = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, DPoP, Content-Type",
  "Access-Control-Expose-Headers": "DPoP-Nonce, WWW-Authenticate",
  Vary: "Origin",
};

async function verifyProof(
  proof: string,
): Promise<{ payload: jose.JWTPayload; jti: string; jkt: string }> {
  const header = jose.decodeProtectedHeader(proof);
  expect(header).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
  expect(header.jwk).toBeTruthy();
  expect(header.jwk).not.toHaveProperty("d");
  const publicKey = await jose.importJWK(header.jwk as jose.JWK, "ES256");
  const { payload } = await jose.jwtVerify(proof, publicKey, { algorithms: ["ES256"] });
  expect(payload.jti).toEqual(expect.any(String));
  return {
    payload,
    jti: payload.jti as string,
    jkt: await jose.calculateJwkThumbprint(header.jwk as jose.JWK, "sha256"),
  };
}

type IdentityProviderOptions = {
  authorizationError?: string;
  callbackState?: string;
  idTokenNonce?: string;
  tokenType?: string;
  refreshGate?: Promise<void>;
  exchangeGate?: Promise<void>;
};

async function installIdentityProvider(page: Page, options: IdentityProviderOptions = {}) {
  const { publicKey, privateKey } = await jose.generateKeyPair("RS256", { modulusLength: 2048 });
  const jwk = await jose.exportJWK(publicKey);
  jwk.kid = "playwright-key";
  jwk.alg = "RS256";
  jwk.use = "sig";
  let transactionState = "";
  let transactionNonce = "";
  let expectedJkt = "";
  let expectedCodeChallenge = "";
  const tokenProofJtis: string[] = [];
  const grants: string[] = [];

  await page.route(`${issuer}/protocol/openid-connect/auth**`, async (route) => {
    const authorization = new URL(route.request().url());
    transactionState = authorization.searchParams.get("state") ?? "";
    transactionNonce = authorization.searchParams.get("nonce") ?? "";
    expectedJkt = authorization.searchParams.get("dpop_jkt") ?? "";
    expectedCodeChallenge = authorization.searchParams.get("code_challenge") ?? "";
    expect(transactionNonce).toBeTruthy();
    expect(expectedJkt).toBeTruthy();
    expect(authorization.searchParams.get("client_id")).toBe(clientId);
    expect(authorization.searchParams.get("response_type")).toBe("code");
    expect(authorization.searchParams.get("scope")).toBe("openid profile email");
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorization.searchParams.get("dpop_jkt")).toBeTruthy();
    const callback = new URL(authorization.searchParams.get("redirect_uri") ?? "");
    expect(callback.pathname).toBe("/public/callback");
    if (options.authorizationError) {
      callback.searchParams.set("error", options.authorizationError);
      callback.searchParams.set("error_description", "untrusted-error-description");
    } else {
      callback.searchParams.set("code", "authorization-code");
    }
    callback.searchParams.set("state", options.callbackState ?? transactionState);
    await fulfillNavigation(route, callback.toString());
  });

  await page.route(tokenEndpoint, async (route: Route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }

    const parameters = new URLSearchParams(route.request().postData() ?? "");
    grants.push(parameters.get("grant_type") ?? "");
    const proof = route.request().headers().dpop;
    expect(proof).toBeTruthy();
    const requestHeaders = await route.request().allHeaders();
    expect(requestHeaders.authorization).toBeUndefined();
    expect(requestHeaders.cookie).toBeUndefined();
    const { payload, jti, jkt } = await verifyProof(proof!);
    expect(payload).toMatchObject({ htm: "POST", htu: tokenEndpoint });
    expect(payload).not.toHaveProperty("ath");
    expect(payload).not.toHaveProperty("nonce");
    expect(jkt).toBe(expectedJkt);
    tokenProofJtis.push(jti);

    if (parameters.get("grant_type") === "authorization_code") {
      await options.exchangeGate;
      expect(parameters.get("client_id")).toBe(clientId);
      expect(parameters.get("code")).toBe("authorization-code");
      const codeVerifier = parameters.get("code_verifier") ?? "";
      expect(codeVerifier).toEqual(expect.any(String));
      const challengeDigest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(codeVerifier),
      );
      expect(jose.base64url.encode(new Uint8Array(challengeDigest))).toBe(expectedCodeChallenge);
      expect(transactionNonce).toBeTruthy();
      const idToken = await new jose.SignJWT({ nonce: options.idTokenNonce ?? transactionNonce })
        .setProtectedHeader({ alg: "RS256", kid: "playwright-key" })
        .setIssuer(issuer)
        .setAudience(clientId)
        .setSubject("demo-user")
        .setIssuedAt()
        .setExpirationTime("5m")
        .sign(privateKey);
      await route.fulfill({
        status: 200,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({
          access_token: "memory-only-access-token",
          refresh_token: "memory-only-refresh-token",
          id_token: idToken,
          expires_in: 60,
          token_type: options.tokenType ?? "DPoP",
        }),
      });
      return;
    }

    expect(parameters.get("grant_type")).toBe("refresh_token");
    expect(parameters.get("client_id")).toBe(clientId);
    expect(parameters.get("refresh_token")).toBe("memory-only-refresh-token");
    await options.refreshGate;
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({
        access_token: "refreshed-memory-only-token",
        refresh_token: "rotated-refresh-token",
        expires_in: 60,
        token_type: "DPoP",
      }),
    });
  });

  await page.route(`${issuer}/protocol/openid-connect/certs`, async (route) => {
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ keys: [jwk] }),
    });
  });
  return {
    tokenProofJtis,
    grants,
    get dpopJkt() {
      return expectedJkt;
    },
    get transactionState() {
      return transactionState;
    },
  };
}

async function installResourceServer(
  page: Page,
  options: { alwaysChallenge?: boolean; gate?: Promise<void> } = {},
) {
  const proofs: Array<{ payload: jose.JWTPayload; jti: string; jkt: string }> = [];
  await page.route(`${resourceUrl}**`, async (route) => {
    if (route.request().method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: corsHeaders });
      return;
    }

    expect(route.request().method()).toBe("GET");
    const authorization = route.request().headers().authorization;
    expect(authorization).toMatch(/^DPoP (memory-only-access-token|refreshed-memory-only-token)$/);
    expect((await route.request().allHeaders()).cookie).toBeUndefined();
    const accessToken = authorization!.slice("DPoP ".length);
    const proof = route.request().headers().dpop;
    expect(proof).toBeTruthy();
    const verified = await verifyProof(proof!);
    expect(verified.payload).toMatchObject({
      htm: "GET",
      htu: resourceUrl,
      ath: await (async () => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken));
        return jose.base64url.encode(new Uint8Array(digest));
      })(),
    });
    proofs.push(verified);
    await options.gate;

    if (proofs.length === 1 || options.alwaysChallenge) {
      if (proofs.length === 1) expect(verified.payload.nonce).toBeUndefined();
      else expect(verified.payload.nonce).toBe("rs-nonce-one");
      await route.fulfill({
        status: 401,
        headers: {
          ...corsHeaders,
          "WWW-Authenticate": 'DPoP error="use_dpop_nonce"',
          "DPoP-Nonce": "rs-nonce-one",
        },
        body: "nonce required",
      });
      return;
    }

    expect(verified.payload.nonce).toBe("rs-nonce-one");
    await route.fulfill({
      status: 200,
      headers: { ...corsHeaders, "Content-Type": "application/json", "DPoP-Nonce": "rs-nonce-two" },
      body: JSON.stringify({ sub: "demo-user", resource: "dpop-api" }),
    });
  });
  return proofs;
}

async function keyRecords(
  page: Page,
): Promise<Array<{ id: string; extractable: boolean; algorithm: string }>> {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const request = indexedDB.open("oauth-dpop-public", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const db = request.result;
          const get = db
            .transaction("transaction-keys", "readonly")
            .objectStore("transaction-keys")
            .getAll();
          get.onerror = () => reject(get.error);
          get.onsuccess = () => {
            resolve(
              get.result.map((record: { id: string; privateKey: CryptoKey }) => ({
                id: record.id,
                extractable: record.privateKey.extractable,
                algorithm: record.privateKey.algorithm.name,
              })),
            );
            db.close();
          };
        };
      }),
  );
}

test("Public Client binds code and refresh to its browser key, retries a nonce, and loses tokens on reload", async ({
  page,
}) => {
  const identityProvider = await installIdentityProvider(page);
  const resourceProofs = await installResourceServer(page);
  await page
    .context()
    .addCookies([{ name: "browser-session", value: "must-not-be-sent", url: origin }]);
  await page.goto("/public");
  await page.getByRole("button", { name: "Keycloakでログイン" }).click();
  await expect(page.getByText("認証済みのsubject:")).toContainText("demo-user");

  const records = await keyRecords(page);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    id: identityProvider.transactionState,
    extractable: false,
    algorithm: "ECDSA",
  });
  const persistentStorage = await page.evaluate(() =>
    JSON.stringify({
      session: Object.entries(sessionStorage),
      local: Object.entries(localStorage),
    }),
  );
  expect(persistentStorage).not.toMatch(/memory-only-access-token|memory-only-refresh-token/);
  expect(await page.evaluate(() => Object.keys(localStorage))).toHaveLength(0);

  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByText('"resource": "dpop-api"')).toBeVisible();
  expect(resourceProofs).toHaveLength(2);
  expect(resourceProofs[0]?.jti).not.toBe(resourceProofs[1]?.jti);
  expect(resourceProofs[0]?.jkt).toBe(identityProvider.dpopJkt);
  expect(resourceProofs[1]?.jkt).toBe(identityProvider.dpopJkt);
  expect(resourceProofs[0]?.payload.nonce).toBeUndefined();
  expect(resourceProofs[1]?.payload.nonce).toBe("rs-nonce-one");

  await page.getByRole("button", { name: "トークンを更新" }).click();
  await expect.poll(() => identityProvider.grants).toEqual(["authorization_code", "refresh_token"]);
  await expect.poll(() => identityProvider.tokenProofJtis.length).toBe(2);
  expect(new Set(identityProvider.tokenProofJtis).size).toBe(2);
  await expect(page.getByRole("button", { name: "トークンを更新" })).toBeEnabled();
  // A refresh returns session metadata, not a Resource Server result.
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toContainText(
    '"resource": "dpop-api"',
  );
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).not.toContainText(
    '"authenticated"',
  );
  await expect(page).toHaveURL(`${origin}/public`);
  expect(await page.evaluate(() => document.body.textContent)).not.toMatch(
    /memory-only-access-token|memory-only-refresh-token|refreshed-memory-only-token|rotated-refresh-token/,
  );

  await page.reload();
  await expect(page.getByText("未認証です。")).toBeVisible();
  await expect(page.getByRole("button", { name: "Keycloakでログイン" })).toBeVisible();
  await expect(page.getByRole("button", { name: "保護されたリソースにアクセス" })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
});

test("logout removes OAuth state, tokens, and the IndexedDB transaction key", async ({ page }) => {
  await installIdentityProvider(page);
  await installResourceServer(page);
  await page.goto("/public");
  await page.getByRole("button", { name: "Keycloakでログイン" }).click();
  await expect(page.getByText("認証済みのsubject:")).toContainText("demo-user");
  expect(await keyRecords(page)).toHaveLength(1);
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toBeVisible();

  await page.getByRole("button", { name: "ログアウトしてブラウザーの状態を削除" }).click();
  await expect(page.getByText("未認証です。")).toBeVisible();
  await expect.poll(async () => keyRecords(page)).toEqual([]);
  const browserState = await page.evaluate(() => ({
    sessionEntries: Object.keys(sessionStorage),
    localEntries: Object.keys(localStorage),
  }));
  expect(browserState.sessionEntries.filter((key) => key.startsWith("oauth:public:"))).toEqual([]);
  expect(browserState.localEntries).toEqual([]);
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
});

function deferredGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function logIn(page: Page): Promise<void> {
  await page.goto("/public");
  await page.getByRole("button", { name: "Keycloakでログイン" }).click();
  await expect(page.getByText("認証済みのsubject:")).toContainText("demo-user");
}

test("callback processing exposes its busy state until code exchange finishes", async ({
  page,
}) => {
  const gate = deferredGate();
  await installIdentityProvider(page, { exchangeGate: gate.promise });
  await page.goto("/public");
  try {
    await page.getByRole("button", { name: "Keycloakでログイン" }).click();
    await expect(page.getByRole("status")).toHaveText(
      "認可レスポンスを検証し、認可コードを交換しています…",
    );
    await expect(page.getByRole("main")).toHaveAttribute("aria-busy", "true");
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    gate.release();
  }
  await expect(page.getByText("認証済みのsubject:")).toContainText("demo-user");
  await expect(page).toHaveURL(`${origin}/public`);
});

test("SPA navigation preserves observable memory-only session state without a second login", async ({
  page,
}) => {
  const identityProvider = await installIdentityProvider(page);
  await logIn(page);
  const navigation = page.getByRole("navigation", { name: "メインナビゲーション" });
  await navigation.getByRole("link", { name: "学習ガイド", exact: true }).click();
  await expect(page).toHaveURL(`${origin}/`);
  await navigation.getByRole("link", { name: "Public Client", exact: true }).click();
  await expect(page.getByText("認証済みのsubject:")).toContainText("demo-user");
  expect(identityProvider.grants).toEqual(["authorization_code"]);
});

test("an empty callback explains that login is required and offers a return route", async ({
  page,
}) => {
  await page.goto("/public/callback");
  await expect(page.getByRole("alert")).toHaveText(
    "認可レスポンスが見つかりません。再ログインしてください。",
  );
  await expect(page.getByRole("status")).toHaveCount(0);
  await page.getByRole("link", { name: "Public Clientに戻る" }).click();
  await expect(page).toHaveURL(`${origin}/public`);
  await expect(page.getByText("未認証です。")).toBeVisible();
});

test("unknown callback state does not exchange tokens or authenticate", async ({ page }) => {
  const identityProvider = await installIdentityProvider(page, { callbackState: "unknown-state" });
  await page.goto("/public");
  await page.getByRole("button", { name: "Keycloakでログイン" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "OAuth stateが存在しないか、有効期限切れ、または使用済みです。",
  );
  expect(identityProvider.grants).toEqual([]);
  await expect(page).toHaveURL(`${origin}/public/callback`);
  await page.getByRole("link", { name: "Public Clientに戻る" }).click();
  await expect(page.getByText("未認証です。")).toBeVisible();
});

for (const scenario of [
  {
    name: "authorization denial",
    options: { authorizationError: "access_denied" },
    error: "認可に失敗しました: access_denied",
    grants: [],
  },
  {
    name: "ID Token nonce mismatch",
    options: { idTokenNonce: "wrong-nonce" },
    error: "ID Tokenのnonceが認可処理と一致しません。",
    grants: ["authorization_code"],
  },
  {
    name: "unbound Bearer token response",
    options: { tokenType: "Bearer" },
    error: "不正なDPoPトークンレスポンス",
    grants: ["authorization_code"],
  },
]) {
  test(`${scenario.name} shows a callback error and removes the transaction key`, async ({
    page,
  }) => {
    const identityProvider = await installIdentityProvider(page, scenario.options);
    await page.goto("/public");
    await page.getByRole("button", { name: "Keycloakでログイン" }).click();
    await expect(page.getByRole("alert")).toContainText(scenario.error);
    await expect(page).toHaveURL(`${origin}/public/callback`);
    expect(identityProvider.grants).toEqual(scenario.grants);
    await expect.poll(() => keyRecords(page)).toEqual([]);
    expect(
      await page.evaluate(() =>
        Object.keys(sessionStorage).filter((key) => key.startsWith("oauth:public:")),
      ),
    ).toEqual([]);
    await expect(page.getByRole("alert")).not.toContainText("untrusted-error-description");
    await page.getByRole("link", { name: "Public Clientに戻る" }).click();
    await expect(page.getByText("未認証です。")).toBeVisible();
  });
}

test("an expired callback rejects the code and deletes the IndexedDB transaction key", async ({
  page,
}) => {
  const identityProvider = await installIdentityProvider(page);
  await page.goto("/public");
  await page.evaluate(async () => {
    const keysPath = "/src/dpop/browser-key.ts";
    const storagePath = "/src/features/public/storage.ts";
    const keys = await import(/* @vite-ignore */ keysPath);
    const storage = await import(/* @vite-ignore */ storagePath);
    await keys.getOrCreateBrowserDpopKeyPair("expired-state");
    storage.saveAuthorizationTransaction(
      "expired-state",
      "verifier",
      "nonce",
      Date.now() - storage.OAUTH_TRANSACTION_TTL_MS,
    );
  });
  await page.goto("/public/callback?code=expired-code&state=expired-state");
  await expect(page.getByRole("alert")).toContainText(
    "OAuth stateが存在しないか、有効期限切れ、または使用済みです。",
  );
  expect(identityProvider.grants).toEqual([]);
  await expect.poll(() => keyRecords(page)).toEqual([]);
});

test("resource access exposes a busy state and disables duplicate actions until nonce retry finishes", async ({
  page,
}) => {
  const gate = deferredGate();
  await installIdentityProvider(page);
  await installResourceServer(page, { gate: gate.promise });
  await logIn(page);
  try {
    await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
    await expect(page.getByRole("status")).toHaveText("保護されたリソースにアクセスしています…");
    await expect(page.getByRole("region", { name: "セッション" })).toHaveAttribute(
      "aria-busy",
      "true",
    );
    for (const name of [
      "トークンを更新",
      "保護されたリソースにアクセス",
      "ログアウトしてブラウザーの状態を削除",
    ]) {
      await expect(page.getByRole("button", { name })).toBeDisabled();
    }
  } finally {
    gate.release();
  }
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toContainText(
    '"resource": "dpop-api"',
  );
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "セッション" })).toHaveAttribute(
    "aria-busy",
    "false",
  );
  await expect(page.getByRole("button", { name: "保護されたリソースにアクセス" })).toBeEnabled();
});

test("refresh updates observable expiry without rendering session metadata as a resource result", async ({
  page,
}) => {
  const gate = deferredGate();
  await installIdentityProvider(page, { refreshGate: gate.promise });
  await logIn(page);
  const expiry = page.getByRole("region", { name: "セッション", exact: true }).locator("time");
  const previousExpiry = await expiry.getAttribute("datetime");
  try {
    await page.getByRole("button", { name: "トークンを更新" }).click();
    await expect(page.getByRole("status")).toHaveText("トークンを更新しています…");
    await expect(page.getByRole("button", { name: "トークンを更新" })).toBeDisabled();
  } finally {
    gate.release();
  }
  await expect(page.getByRole("button", { name: "トークンを更新" })).toBeEnabled();
  await expect(expiry).not.toHaveAttribute("datetime", previousExpiry!);
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("repeated nonce challenges stop after one retry and return the page to an actionable error state", async ({
  page,
}) => {
  await installIdentityProvider(page);
  const proofs = await installResourceServer(page, { alwaysChallenge: true });
  await logIn(page);
  await page.getByRole("button", { name: "保護されたリソースにアクセス" }).click();
  await expect(page.getByRole("alert")).toHaveText("Resource ServerがHTTP 401を返しました");
  expect(proofs).toHaveLength(2);
  expect(proofs[0]!.jti).not.toBe(proofs[1]!.jti);
  await expect(page.getByRole("status")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "保護されたリソースにアクセス" })).toBeEnabled();
  await expect(page.getByRole("region", { name: "Resource Serverのレスポンス" })).toHaveCount(0);
});
