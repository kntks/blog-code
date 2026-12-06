import { authConfig } from "./config";
import { createDpopProof } from "./dpop";

export type TokenResponse = {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  expires_in: number;
  refresh_expires_in?: number;
  token_type: string;
  scope?: string;
};

let authorizationServerNonce: string | undefined;

async function executeTokenRequest(
  body: URLSearchParams,
  allowNonceRetry = true,
): Promise<TokenResponse> {
  const proof = await createDpopProof({
    url: authConfig.tokenEndpoint,
    method: "POST",
    nonce: authorizationServerNonce,
  });

  const response = await fetch(authConfig.tokenEndpoint, {
    method: "POST",

    headers: {
      "Content-Type": "application/x-www-form-urlencoded",

      DPoP: proof,
    },

    body,
  });

  const nextNonce = response.headers.get("DPoP-Nonce");

  if (nextNonce) {
    authorizationServerNonce = nextNonce;
  }

  const result = await response.json();

  if (!response.ok && result.error === "use_dpop_nonce" && nextNonce && allowNonceRetry) {
    // 新しい jti / iat / nonce で
    // DPoP proof を作り直す
    return executeTokenRequest(body, false);
  }

  if (!response.ok) {
    throw new Error(result.error_description ?? result.error ?? "Token request failed");
  }

  return result as TokenResponse;
}

export function exchangeAuthorizationCode(
  code: string,
  codeVerifier: string,
): Promise<TokenResponse> {
  return executeTokenRequest(
    new URLSearchParams({
      grant_type: "authorization_code",
      client_id: authConfig.clientId,
      code,
      redirect_uri: authConfig.redirectUri,
      code_verifier: codeVerifier,
    }),
  );
}

export function refreshAccessToken(refreshToken: string): Promise<TokenResponse> {
  return executeTokenRequest(
    new URLSearchParams({
      grant_type: "refresh_token",
      client_id: authConfig.clientId,
      refresh_token: refreshToken,
    }),
  );
}
