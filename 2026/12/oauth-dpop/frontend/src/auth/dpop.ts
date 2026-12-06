import * as jose from "jose";
import { getDpopKeyPair } from "./dpop-key-store";

type CreateDpopProofParams = {
  url: string;
  method: string;
  accessToken?: string;
  nonce?: string;
};

function normalizeHtu(value: string): string {
  const url = new URL(value, window.location.origin);

  // RFC 9449:
  // htu には query / fragment を含めない
  url.search = "";
  url.hash = "";

  return url.toString();
}

async function calculateAccessTokenHash(accessToken: string): Promise<string> {
  const data = new TextEncoder().encode(accessToken);

  const digest = await crypto.subtle.digest("SHA-256", data);

  return jose.base64url.encode(new Uint8Array(digest));
}

export async function getDpopJkt(): Promise<string> {
  const { publicKey } = await getDpopKeyPair();

  return jose.calculateJwkThumbprint(publicKey, "sha256");
}

export async function createDpopProof({
  url,
  method,
  accessToken,
  nonce,
}: CreateDpopProofParams): Promise<string> {
  const { privateKey, publicKey } = await getDpopKeyPair();

  const publicJwk = await jose.exportJWK(publicKey);

  const payload: jose.JWTPayload = {
    htm: method.toUpperCase(),
    htu: normalizeHtu(url),
  };

  if (accessToken) {
    payload.ath = await calculateAccessTokenHash(accessToken);
  }

  if (nonce) {
    payload.nonce = nonce;
  }

  return new jose.SignJWT(payload)
    .setProtectedHeader({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: publicJwk,
    })
    .setJti(crypto.randomUUID())
    .setIssuedAt()
    .sign(privateKey);
}
