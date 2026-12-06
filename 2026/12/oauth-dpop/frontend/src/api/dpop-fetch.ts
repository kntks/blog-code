import { createDpopProof } from "../auth/dpop";

import { getAccessToken } from "../auth/token-store";

const resourceNonces = new Map<string, string>();

// TODO: new URLの引数をそのまま使用するとopen redirectsの影響でoriginが変わる場合がある。
// safeな方法でoriginを取得する必要がある。
function nonceKey(url: string): string {
  return new URL(url).origin;
}

async function execute(
  url: string,
  init: RequestInit,
  accessToken: string,
  retryNonce: boolean,
): Promise<Response> {
  const method = init.method?.toUpperCase() ?? "GET";

  const key = nonceKey(url);

  const nonce = resourceNonces.get(key);

  const proof = await createDpopProof({
    url,
    method,
    accessToken,
    nonce,
  });

  const headers = new Headers(init.headers);

  headers.set("Authorization", `DPoP ${accessToken}`);

  headers.set("DPoP", proof);

  const response = await fetch(url, {
    ...init,
    method,
    headers,
  });

  const nextNonce = response.headers.get("DPoP-Nonce");

  if (nextNonce) {
    resourceNonces.set(key, nextNonce);
  }

  if (response.status === 401 && nextNonce && retryNonce) {
    // proof は使い回さない。
    // 新しい nonce / jti / iat で再作成する。
    return execute(url, init, accessToken, false);
  }

  return response;
}

export async function dpopFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const accessToken = await getAccessToken();

  return execute(url, init, accessToken, true);
}
