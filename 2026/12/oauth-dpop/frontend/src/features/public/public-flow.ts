import * as jose from "jose";
import { authConfig, resourceEndpoint } from "../../auth/config";
import { createCodeChallenge, createCodeVerifier, createState } from "../../auth/pkce";
import {
  calculateBrowserDpopJkt,
  deleteAllBrowserDpopKeys,
  deleteBrowserDpopKey,
  getBrowserDpopKeyPair,
  getOrCreateBrowserDpopKeyPair,
  type BrowserDpopKeyPair,
} from "../../dpop/browser-key";
import {
  exchangePublicAuthorizationCode,
  refreshPublicTokens,
  type TokenResponse,
} from "./token-client";
import { verifyPublicIdToken } from "./oidc";
import {
  clearAuthorizationTransactions,
  consumeAuthorizationTransaction,
  getPendingAuthorizationTransactions,
  saveAuthorizationTransaction,
  type PublicAuthorizationTransaction,
} from "./storage";
import { clearResourceServerNonces, fetchPublicResource } from "./resource";
import { calculateAccessTokenHash } from "../../dpop/proof";
import { appendTraceEvent, confirmationThumbprint, decodeJWTForTrace } from "../trace/trace";
import { getResourceNonceEnabled, learningResourceURL } from "../trace/nonce-mode";

import { runPublicLab } from "../lab/public-lab";
import type { ResourceFailureCase, FailureResult } from "../lab/cases";

type PublicSession = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  keyId: string;
  keyPair: BrowserDpopKeyPair;
  subject: string;
};

export type PublicSessionView = {
  authenticated: true;
  subject: string;
  expiresAt: number;
};

let activeSession: PublicSession | null = null;
let currentSessionView: PublicSessionView | null = null;
let refreshInFlight: Promise<void> | null = null;
let callbackInFlight: Promise<PublicSessionView | null> | null = null;
let logoutInFlight: Promise<void> | null = null;
let sessionEpoch = 0;
const sessionListeners = new Set<() => void>();

// UI に公開する情報を token や鍵のないスナップショットに変換する。
// セッション本体を返すと、UI から認証情報を参照・変更できてしまうため。
function sessionView(session: PublicSession): PublicSessionView {
  return { authenticated: true, subject: session.subject, expiresAt: session.expiresAt };
}

// セッション変更時だけスナップショットを更新し、購読者に通知する。
// 読み取りのたびに新しいオブジェクトを返すと、React の購読で参照が安定しないため。
function publishSession(): void {
  currentSessionView = activeSession ? sessionView(activeSession) : null;
  for (const listener of sessionListeners) listener();
}

// セッション変更を購読し、解除関数を返す。
// UI で定期的にポーリングするより、変更時だけ通知して不要な更新を避けるため。
export function subscribePublicSession(listener: () => void): () => void {
  sessionListeners.add(listener);
  return () => sessionListeners.delete(listener);
}

// 最後に公開したスナップショットを返す。
// getter 内で再生成すると、状態が同じでも購読側には変更として見えるため。
export function getPublicSessionSnapshot(): PublicSessionView | null {
  return currentSessionView;
}

// ID Token を認可要求と照合するため、予測困難な OIDC nonce を作る。
// Resource Server の DPoP nonce は用途と発行元が異なるので流用しない。
function randomNonce(): string {
  return jose.base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
}

// ログアウト前に開始した認証処理でないことを確認する。
// activeSession の有無だけでは、まだセッションを作っていない処理の失効を判定できないため。
function assertSessionEpoch(epoch: number): void {
  if (epoch !== sessionEpoch) throw new Error("Your session ended; log in again");
}

// 処理開始時のセッションが、現在も同じセッションであることを確認する。
// ログイン済みかだけの確認では、再ログイン後に古い応答を適用してしまうため。
function assertActiveSession(session: PublicSession): void {
  if (activeSession !== session) throw new Error("Your session ended; log in again");
}

// 認可要求のパラメーターを組み立て、PKCE と DPoP 鍵をバインドする。
// PKCE だけでは認可コードと DPoP 鍵の対応を通知できないため、dpop_jkt も付ける。
async function buildAuthorizationRequest(
  state: string,
  codeVerifier: string,
  oidcNonce: string,
  keyPair: BrowserDpopKeyPair,
): Promise<{ url: URL; jwkThumbprint: string }> {
  const jwkThumbprint = await calculateBrowserDpopJkt(keyPair.publicKey);
  const url = new URL(authConfig.authorizationEndpoint);
  url.searchParams.set("client_id", authConfig.clientId);
  url.searchParams.set("redirect_uri", authConfig.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("response_mode", "query");
  url.searchParams.set("scope", "openid profile email");
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", oidcNonce);
  url.searchParams.set("code_challenge", await createCodeChallenge(codeVerifier));
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("dpop_jkt", jwkThumbprint);
  return { url, jwkThumbprint };
}

// 認可要求の構成だけをトレースに記録する。
// 完成した URL を保存すると、state や OIDC nonce まで記録してしまうため。
function recordAuthorizationRequest(jwkThumbprint: string): void {
  appendTraceEvent({
    actor: "browser",
    scenario: "public",
    protocolStep: "authorization_request",
    request: {
      method: "GET",
      endpoint: authConfig.authorizationEndpoint,
      responseType: "code",
      pkce: "S256",
      dpopJkt: true,
    },
    response: { redirectPrepared: true },
    jwkThumbprint,
    validationResult: { status: "success" },
    rfcSection: "RFC 9449 §10",
  });
}

// 鍵とトランザクションを準備してから認可エンドポイントへ遷移する。
// ログアウトの鍵削除が完了する前に開始すると、新しい認可要求の鍵まで消されるため。
export async function startPublicLogin(): Promise<void> {
  await logoutInFlight;
  const epoch = sessionEpoch;
  getPendingAuthorizationTransactions();

  const state = createState();
  const codeVerifier = createCodeVerifier();
  const oidcNonce = randomNonce();
  const keyPair = await getOrCreateBrowserDpopKeyPair(state);
  try {
    assertSessionEpoch(epoch);
    saveAuthorizationTransaction(state, codeVerifier, oidcNonce);
    const request = await buildAuthorizationRequest(state, codeVerifier, oidcNonce, keyPair);
    assertSessionEpoch(epoch);
    recordAuthorizationRequest(request.jwkThumbprint);
    window.location.assign(request.url.toString());
  } catch (error) {
    sessionStorage.removeItem(`oauth:public:${state}`);
    await deleteBrowserDpopKey(state);
    throw error;
  }
}

// 同時に呼ばれたコールバック処理は一つの Promise を共有する。
// 呼び出しごとに交換すると、一度しか使えない state と認可コードを競合させるため。
export function completePublicCallback(): Promise<PublicSessionView | null> {
  if (!callbackInFlight) {
    const operation = processPublicCallback().finally(() => {
      if (callbackInFlight === operation) callbackInFlight = null;
    });
    callbackInFlight = operation;
  }
  return callbackInFlight;
}

type CallbackParameters = {
  state: string;
  code?: string;
  oauthError?: string;
};

// パラメーターを読み取り、履歴の URL を消してから重複と state を検証する。
// URL を残すと認可コードが履歴に残り、重複を許すと値の解釈が曖昧になるため。
function readCallbackParameters(): CallbackParameters | null {
  const callbackUrl = new URL(window.location.href);
  const codeValues = callbackUrl.searchParams.getAll("code");
  const stateValues = callbackUrl.searchParams.getAll("state");
  const errorValues = callbackUrl.searchParams.getAll("error");
  const code = codeValues[0];
  const state = stateValues[0];
  const oauthError = errorValues[0];
  if (!code && !state && !oauthError) return null;

  // OAuthのコールバックURLからクエリパラメーターを取り除く
  // 検証に失敗したコールバックでも、認可コードを URL に残さない。
  window.history.replaceState(window.history.state ?? {}, "", callbackUrl.pathname);
  if (codeValues.length > 1 || stateValues.length > 1 || errorValues.length > 1) {
    throw new Error("OAuth callback contains duplicate parameters");
  }
  if (!state) {
    throw new Error("OAuth callback is missing state");
  }

  return { code, state, oauthError };
}

// 認可エラーやコード欠落時には、このトランザクションの鍵を削除する。
// エラー応答の error_description は任意の情報を含むので、そのまま表示しない。
async function requireAuthorizationCode(
  callback: CallbackParameters,
  transaction: PublicAuthorizationTransaction,
): Promise<string> {
  const { code, oauthError } = callback;
  if (oauthError) {
    await deleteBrowserDpopKey(transaction.keyId);
    const errorCode = /^[a-z_]{1,64}$/.test(oauthError) ? oauthError : "invalid_response";
    throw new Error(`Authorization failed: ${errorCode}`);
  }
  if (!code) {
    await deleteBrowserDpopKey(transaction.keyId);
    throw new Error("OAuth callback is missing authorization code");
  }

  return code;
}

// トランザクションの鍵でコードを交換し、検証済みの ID Token からセッションを作る。
// 鍵がなければ新規生成せず拒否する。別の鍵では認可要求との対応が失われるため。
async function createCallbackSession(
  code: string,
  transaction: PublicAuthorizationTransaction,
  epoch: number,
): Promise<{ session: PublicSession; tokens: TokenResponse; jwkThumbprint: string }> {
  try {
    const storedKeyPair = await getBrowserDpopKeyPair(transaction.keyId);
    if (!storedKeyPair)
      throw new Error("The DPoP key for this authorization transaction is unavailable");
    const keyPair = storedKeyPair;
    assertSessionEpoch(epoch);
    const tokens = await exchangePublicAuthorizationCode(code, transaction.codeVerifier, keyPair);
    assertSessionEpoch(epoch);
    if (!tokens.id_token) throw new Error("The token response did not include an ID Token");
    const identity = await verifyPublicIdToken(tokens.id_token, transaction.oidcNonce);
    const jwkThumbprint = await calculateBrowserDpopJkt(keyPair.publicKey);
    assertSessionEpoch(epoch);
    const session: PublicSession = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      expiresAt: Date.now() + tokens.expires_in * 1000,
      keyId: transaction.keyId,
      keyPair,
      subject: identity.subject,
    };
    return { session, tokens, jwkThumbprint };
  } catch (error) {
    await deleteBrowserDpopKey(transaction.keyId);
    throw error;
  }
}

// コード交換と refresh の結果を、共通の形式でトレースに記録する。
// 生の応答を記録すると、refresh token や ID Token まで保存してしまうため。
function recordTokenResponse(
  tokens: TokenResponse,
  jwkThumbprint: string,
  grantType: "authorization_code" | "refresh_token",
): void {
  const accessJWT = decodeJWTForTrace(tokens.access_token);
  appendTraceEvent({
    actor: "browser",
    scenario: "public",
    protocolStep: grantType === "authorization_code" ? "token_exchange" : "token_refresh",
    request: {
      method: "POST",
      endpoint: authConfig.tokenEndpoint,
      grantType,
    },
    response: { status: 200, tokenType: tokens.token_type, expiresIn: tokens.expires_in },
    jwt: accessJWT,
    jwkThumbprint,
    cnfJkt: confirmationThumbprint(accessJWT),
    validationResult: { status: "success" },
    rfcSection: "RFC 9449 §5",
  });
}

// 再ログインで使わなくなった鍵だけを削除する。
// 個別削除の失敗で新しいログインを失敗させない。ログアウト時には全鍵を削除するため。
async function removePreviousSessionKey(
  previousKeyId: string | undefined,
  keyId: string,
): Promise<void> {
  if (!previousKeyId || previousKeyId === keyId) return;
  try {
    await deleteBrowserDpopKey(previousKeyId);
  } catch {
    // 個別の鍵を削除できなくても、ログアウト時の全鍵削除は試みる。
  }
}

// URL 検証、state の消費、コード交換、セッション公開の順に処理する。
// 検証途中でセッションを公開すると、不正な ID Token や古い応答でもログインできるため。
async function processPublicCallback(): Promise<PublicSessionView | null> {
  const epoch = sessionEpoch;
  await logoutInFlight;
  assertSessionEpoch(epoch);
  const callback = readCallbackParameters();
  if (!callback) return null;

  const transaction = consumeAuthorizationTransaction(callback.state);
  if (!transaction)
    throw new Error("OAuth state is missing, expired, or already used. Please log in again.");
  const code = await requireAuthorizationCode(callback, transaction);
  const result = await createCallbackSession(code, transaction, epoch);
  assertSessionEpoch(epoch);

  const previousKeyId = activeSession?.keyId;
  refreshInFlight = null;
  activeSession = result.session;
  recordTokenResponse(result.tokens, result.jwkThumbprint, "authorization_code");
  publishSession();
  await removePreviousSessionKey(previousKeyId, transaction.keyId);
  assertSessionEpoch(epoch);
  return currentSessionView;
}

// token を含まない、現在のセッション表示を返す。
// 内部セッションは返さず、認証情報の寿命をこのモジュールで管理するため。
export function getPublicSession(): PublicSessionView | null {
  return currentSessionView;
}

// 現在のセッションにだけ refresh の結果を適用し、変更を公開する。
// await 後の同一性確認を省くと、ログアウトや再ログイン後に古い応答を適用するため。
async function refreshSession(session: PublicSession): Promise<void> {
  if (!session.refreshToken) throw new Error("No refresh token is available; log in again");
  const tokens = await refreshPublicTokens(session.refreshToken, session.keyPair);
  const jwkThumbprint = await calculateBrowserDpopJkt(session.keyPair.publicKey);
  assertActiveSession(session);
  session.accessToken = tokens.access_token;
  session.refreshToken = tokens.refresh_token ?? session.refreshToken;
  session.expiresAt = Date.now() + tokens.expires_in * 1000;
  recordTokenResponse(tokens, jwkThumbprint, "refresh_token");
  publishSession();
}

// 手動更新と自動更新を、進行中の一つの refresh にまとめる。
// 並列に交換すると、refresh token のローテーション結果が競合するため。
function refreshSessionOnce(session: PublicSession): Promise<void> {
  if (!refreshInFlight) {
    const operation = refreshSession(session).finally(() => {
      if (refreshInFlight === operation) refreshInFlight = null;
    });
    refreshInFlight = operation;
  }
  return refreshInFlight;
}

// 期限の 30 秒前から必要に応じて refresh し、利用可能なセッションを返す。
// 期限ぎりぎりまで待つと、Resource Server に届く前に token が失効する可能性があるため。
async function getUsableSession(): Promise<PublicSession> {
  const session = activeSession;
  if (!session) throw new Error("Not authenticated; log in to continue");
  if (Date.now() < session.expiresAt - 30_000) return session;

  await refreshSessionOnce(session);
  assertActiveSession(session);
  return session;
}

// UI からの手動 refresh も、同時実行を抑止する共通処理を使う。
// 自動 refresh と別経路にすると、同じ refresh token を並列使用するため。
export async function refreshPublicSession(): Promise<PublicSessionView> {
  const session = activeSession;
  if (!session) throw new Error("Not authenticated; log in to continue");
  await refreshSessionOnce(session);
  assertActiveSession(session);
  return sessionView(session);
}

// リソース取得時に使った token と鍵の対応、HTTP の結果を記録する。
// refresh 後の session.accessToken を読むと、実際に送った token と記録がずれるため。
async function recordResourceResponse(
  session: PublicSession,
  accessToken: string,
  endpoint: string,
  nonceEnabled: boolean,
  response: Response,
): Promise<void> {
  const jwkThumbprint = await calculateBrowserDpopJkt(session.keyPair.publicKey);
  const ath = await calculateAccessTokenHash(accessToken);
  assertActiveSession(session);
  const accessJWT = decodeJWTForTrace(accessToken);
  appendTraceEvent({
    actor: "browser",
    scenario: "public",
    protocolStep: "resource_request",
    request: { method: "GET", endpoint, authorizationScheme: "DPoP", nonceEnabled },
    response: { status: response.status, nonceIssued: response.headers.has("DPoP-Nonce") },
    jwt: accessJWT,
    jwkThumbprint,
    ath,
    cnfJkt: confirmationThumbprint(accessJWT),
    validationResult: response.ok
      ? { status: "success" }
      : { status: "rejected", reason: `HTTP ${response.status}` },
    rfcSection: "RFC 9449 §7",
  });
}

// nonce モードに応じた URL に送り、成功した JSON 応答だけを呼び出し側へ返す。
// 通信開始時の認証確認だけでは不十分なので、応答処理後にも同じセッションか確認する。
export async function requestPublicResource(): Promise<unknown> {
  const session = await getUsableSession();
  assertActiveSession(session);
  const accessToken = session.accessToken;
  const nonceEnabled = getResourceNonceEnabled();
  const endpoint = nonceEnabled ? resourceEndpoint : learningResourceURL(resourceEndpoint);
  const response = await fetchPublicResource(
    endpoint,
    { method: "GET", headers: { Accept: "application/json" } },
    accessToken,
    session.keyPair,
  );
  await recordResourceResponse(session, accessToken, endpoint, nonceEnabled, response);
  assertActiveSession(session);
  if (!response.ok) {
    throw new Error(`Resource Server returned HTTP ${response.status}`);
  }
  const resource = await response.json();
  assertActiveSession(session);
  return resource;
}

// 有効なセッションを使い、学習用の失敗ケースを実行する。
// 認証状態を一度だけ確認すると、実行中のログアウトを見逃すので検証関数も渡す。
export async function runPublicFailureLab(id: ResourceFailureCase): Promise<FailureResult> {
  const session = await getUsableSession();
  return runPublicLab(id, resourceEndpoint, session.accessToken, session.keyPair, () =>
    assertActiveSession(session),
  );
}

// 同期的にセッションを失効させ、その後のストレージ削除は共有 Promise で行う。
// 鍵の削除完了まで失効を待つと、その間に古い認証処理が結果を適用できるため。
export function logoutPublicSession(): Promise<void> {
  if (logoutInFlight) return logoutInFlight;
  const session = activeSession;
  sessionEpoch += 1;
  activeSession = null;
  refreshInFlight = null;
  callbackInFlight = null;
  clearResourceServerNonces();
  publishSession();
  const operation = cleanupPublicSession(session).finally(() => {
    if (logoutInFlight === operation) logoutInFlight = null;
  });
  logoutInFlight = operation;
  return operation;
}

// ログアウトを記録し、トランザクションと全 DPoP 鍵を順に削除する。
// 一つの削除や記録が失敗しても、finally で残りの削除を試みる必要があるため。
async function cleanupPublicSession(session: PublicSession | null): Promise<void> {
  try {
    if (session) {
      appendTraceEvent({
        actor: "browser",
        scenario: "public",
        protocolStep: "logout",
        request: { localCleanup: true },
        response: { sessionDeleted: true },
        jwkThumbprint: await calculateBrowserDpopJkt(session.keyPair.publicKey),
        validationResult: { status: "success" },
        rfcSection: "RFC 9449 §5",
      });
    }
  } finally {
    try {
      await clearAuthorizationTransactions();
    } finally {
      await deleteAllBrowserDpopKeys();
    }
  }
}
