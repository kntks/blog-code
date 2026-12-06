import * as jose from "jose";
import { authConfig } from "../../auth/config";

let remoteJwks: ReturnType<typeof jose.createRemoteJWKSet> | undefined;

// JWKS の取得器を再利用する。
// 毎回作り直すと、jose が管理する鍵のキャッシュを利用できないため。
function getRemoteJwks(): ReturnType<typeof jose.createRemoteJWKSet> {
  remoteJwks ??= jose.createRemoteJWKSet(new URL(authConfig.jwksEndpoint));
  return remoteJwks;
}

export type VerifiedIdentity = {
  subject: string;
  claims: jose.JWTPayload;
};

// 署名検証済みの claim が認可トランザクションに対応することを確認する。
// 署名が正しくても、別の認可要求の ID Token は受け入れないため。
function identityFromVerifiedClaims(
  payload: jose.JWTPayload,
  expectedNonce: string,
): VerifiedIdentity {
  if (payload.nonce !== expectedNonce) {
    throw new Error("The ID Token nonce does not match the authorization transaction");
  }
  if (typeof payload.sub !== "string" || payload.sub.length === 0) {
    throw new Error("The ID Token does not contain a subject");
  }
  return { subject: payload.sub, claims: payload };
}

// 署名・発行者・宛先・期限を検証してから、nonce と subject を確認する。
// JWT のデコードだけでは改ざんや別クライアント向けの発行を検出できないため。
export async function verifyPublicIdToken(
  idToken: string,
  expectedNonce: string,
): Promise<VerifiedIdentity> {
  const { payload } = await jose.jwtVerify(idToken, getRemoteJwks(), {
    issuer: authConfig.issuer,
    audience: authConfig.clientId,
    requiredClaims: ["sub", "exp", "iat", "nonce"],
  });
  return identityFromVerifiedClaims(payload, expectedNonce);
}
