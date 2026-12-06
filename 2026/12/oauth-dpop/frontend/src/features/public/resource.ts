import type { BrowserDpopKeyPair } from "../../dpop/browser-key";
import { createBrowserDpopProof } from "../../dpop/proof";
import { appendTraceEvent, decodeJWTForTrace } from "../trace/trace";

// Scope nonces by signing key and resource origin without keeping an otherwise
// unreferenced session CryptoKey alive just for caching. Logout resets the cache explicitly.
let resourceNonces = new WeakMap<CryptoKey, Map<string, string>>();
type ProofFactory = typeof createBrowserDpopProof;

type NonceSession = {
  cache: typeof resourceNonces;
  nonces: Map<string, string>;
  origin: string;
};

type ResourceRequest = {
  url: string;
  method: string;
  init: RequestInit;
  accessToken: string;
  keyPair: BrowserDpopKeyPair;
  fetcher: typeof fetch;
  proofFactory: ProofFactory;
};

function getNonceSession(keyPair: BrowserDpopKeyPair, origin: string): NonceSession {
  const cache = resourceNonces;
  const nonces = cache.get(keyPair.privateKey) ?? new Map<string, string>();
  cache.set(keyPair.privateKey, nonces);
  return { cache, nonces, origin };
}

function isSessionActive(session: NonceSession): boolean {
  return session.cache === resourceNonces;
}

function isNonceChallenge(response: Response): boolean {
  if (response.status !== 401) return false;
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  return (
    /^DPoP\s/i.test(challenge) &&
    /(?:^|[\s,])error\s*=\s*"?use_dpop_nonce"?(?:[,\s]|$)/i.test(challenge)
  );
}

function cacheResponseNonce(session: NonceSession, response: Response): string | null {
  const nextNonce = response.headers.get("DPoP-Nonce");
  if (nextNonce) session.nonces.set(session.origin, nextNonce);
  return nextNonce;
}

// 呼び出すたびに最新の nonce を使い、新しい Proof を生成して送信する。
async function sendResourceRequest(request: ResourceRequest, session: NonceSession) {
  const { url, method, init, accessToken, keyPair, fetcher, proofFactory } = request;
  const proof = await proofFactory({
    keyPair,
    url,
    method,
    accessToken,
    nonce: session.nonces.get(session.origin),
  });
  if (!isSessionActive(session)) throw new Error("The resource session ended");

  const headers = new Headers(init.headers);
  headers.set("Authorization", `DPoP ${accessToken}`);
  headers.set("DPoP", proof);

  const response = await fetcher(url, {
    ...init,
    method,
    credentials: "omit",
    cache: "no-store",
    redirect: "error",
    headers,
  });
  return { response, proof };
}

function recordNonceChallenge(url: string, method: string, proof: string, attempt: number): void {
  const jwt = decodeJWTForTrace(proof);
  appendTraceEvent({
    actor: "browser",
    scenario: "public",
    protocolStep: "nonce_challenge",
    request: { method, endpoint: url, attempt },
    response: { status: 401, error: "use_dpop_nonce", freshProofRetry: attempt === 1 },
    jwt,
    ath: typeof jwt.payload.ath === "string" ? jwt.payload.ath : "",
    validationResult: { status: "rejected", reason: "Resource Server requires a fresh nonce" },
    rfcSection: "RFC 9449 §9",
  });
}

export async function fetchPublicResource(
  url: string,
  init: RequestInit,
  accessToken: string,
  keyPair: BrowserDpopKeyPair,
  fetcher: typeof fetch = fetch,
  proofFactory: ProofFactory = createBrowserDpopProof,
): Promise<Response> {
  const target = new URL(url);
  const method = init.method?.toUpperCase() ?? "GET";
  const session = getNonceSession(keyPair, target.origin);
  const request: ResourceRequest = {
    url: target.toString(),
    method,
    init,
    accessToken,
    keyPair,
    fetcher,
    proofFactory,
  };

  // 初回の nonce challenge に限り、最新の nonce を含む Proof で一度だけ再試行する。
  for (let attempt = 1; ; attempt++) {
    const { response, proof } = await sendResourceRequest(request, session);
    // ログアウト後に届いた応答では nonce を保存せず、再試行もしない。
    if (!isSessionActive(session)) return response;

    const nextNonce = cacheResponseNonce(session, response);
    if (!nextNonce || !isNonceChallenge(response)) return response;

    recordNonceChallenge(url, method, proof, attempt);
    if (attempt === 2) return response;

    await response.body?.cancel().catch(() => undefined);
  }
}

export function clearResourceServerNonces(): void {
  resourceNonces = new WeakMap<CryptoKey, Map<string, string>>();
}
