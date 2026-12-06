import { authConfig } from "../../auth/config";
import type { BrowserDpopKeyPair } from "../../dpop/browser-key";
import { createBrowserDpopProof } from "../../dpop/proof";

export type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  token_type: string;
};

type TokenError = { error?: unknown };

// 必須フィールド、任意フィールド、DPoP の token_type を検証する。
// 型アサーションだけでは外部レスポンスの欠落や Bearer token を拒否できないため。
function hasValidTokenShape(value: unknown): value is TokenResponse {
  if (!value || typeof value !== "object") return false;
  const response = value as Partial<TokenResponse>;
  return (
    typeof response.access_token === "string" &&
    response.access_token.length > 0 &&
    typeof response.expires_in === "number" &&
    Number.isFinite(response.expires_in) &&
    response.expires_in > 0 &&
    (response.refresh_token === undefined ||
      (typeof response.refresh_token === "string" && response.refresh_token.length > 0)) &&
    (response.id_token === undefined ||
      (typeof response.id_token === "string" && response.id_token.length > 0)) &&
    typeof response.token_type === "string" &&
    response.token_type.toLowerCase() === "dpop"
  );
}

// JSON として読めない応答は、後続の応答検証で扱える null にする。
// JSON の例外をそのまま返すと、HTTP エラーと不正な成功応答を区別できないため。
async function parseJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

// 新しい Proof を作り、トークンエンドポイントへ一度だけ送信する。
// この構成の Keycloak 26.7.3 は認可サーバーの DPoP nonce に未対応なので、
// Resource Server の nonce リトライ処理を流用しない。
async function sendTokenRequest(
  body: URLSearchParams,
  keyPair: BrowserDpopKeyPair,
): Promise<Response> {
  const proof = await createBrowserDpopProof({
    keyPair,
    url: authConfig.tokenEndpoint,
    method: "POST",
  });
  return fetch(authConfig.tokenEndpoint, {
    method: "POST",
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      DPoP: proof,
    },
    body,
  });
}

// エラー表示には形式を制限したコードか HTTP ステータスだけを使う。
// error_description などの任意の文字列には認証情報が含まれる可能性があるため。
function tokenErrorCode(payload: unknown, status: number): string {
  const error = payload as TokenError | null;
  return typeof error?.error === "string" && /^[a-z_]{1,64}$/.test(error.error)
    ? error.error
    : `HTTP ${status}`;
}

// HTTP の成否と、成功時のレスポンス形式を順に検証する。
// HTTP 200 だけでは、利用可能な DPoP token が返ったと判断できないため。
async function readTokenResponse(response: Response): Promise<TokenResponse> {
  const payload = await parseJson(response);
  if (!response.ok) {
    throw new Error(
      `Token endpoint rejected the request: ${tokenErrorCode(payload, response.status)}`,
    );
  }
  if (!hasValidTokenShape(payload)) {
    throw new Error("Token endpoint returned an invalid DPoP token response");
  }
  return payload;
}

// 送信と応答検証をまとめ、認可コード交換と refresh で同じ検証を使う。
// grant ごとに通信処理を複製すると、Proof 生成や安全性の設定が食い違うため。
async function executeTokenRequest(
  body: URLSearchParams,
  keyPair: BrowserDpopKeyPair,
): Promise<TokenResponse> {
  const response = await sendTokenRequest(body, keyPair);
  return readTokenResponse(response);
}

// 認可コードと PKCE verifier を、認可要求に使った鍵で交換する。
// Public Client に client_secret を置いてもブラウザーでは秘密にできないため。
export function exchangePublicAuthorizationCode(
  code: string,
  codeVerifier: string,
  keyPair: BrowserDpopKeyPair,
): Promise<TokenResponse> {
  return executeTokenRequest(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: authConfig.clientId,
      code,
      redirect_uri: authConfig.redirectUri,
      code_verifier: codeVerifier,
    }),
    keyPair,
  );
}

// 同じ DPoP 鍵を使って refresh token を交換する。
// 別の鍵に切り替えると、発行済み refresh token の鍵バインディングを満たせないため。
export function refreshPublicTokens(
  refreshToken: string,
  keyPair: BrowserDpopKeyPair,
): Promise<TokenResponse> {
  return executeTokenRequest(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: authConfig.clientId,
      refresh_token: refreshToken,
    }),
    keyPair,
  );
}
