import * as jose from "jose";
import type { BrowserDpopKeyPair } from "./browser-key";

export type CreateDpopProofOptions = {
  keyPair: BrowserDpopKeyPair;
  url: string;
  method: string;
  accessToken?: string;
  nonce?: string;
  now?: number;
  jti?: string;
};

export function normalizeDpopHtu(value: string): string {
  const url = new URL(value);
  url.search = "";
  url.hash = "";
  return url.toString();
}

export async function calculateAccessTokenHash(accessToken: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken));
  return jose.base64url.encode(new Uint8Array(digest));
}

export async function createBrowserDpopProof({
  keyPair,
  url,
  method,
  accessToken,
  nonce,
  now,
  jti,
}: CreateDpopProofOptions): Promise<string> {
  const payload: jose.JWTPayload = {
    htm: method.toUpperCase(),
    htu: normalizeDpopHtu(url),
  };
  if (accessToken !== undefined) payload.ath = await calculateAccessTokenHash(accessToken);
  if (nonce !== undefined) payload.nonce = nonce;

  const builder = new jose.SignJWT(payload)
    .setProtectedHeader({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: await jose.exportJWK(keyPair.publicKey),
    })
    .setJti(jti ?? crypto.randomUUID());

  if (now === undefined) builder.setIssuedAt();
  else builder.setIssuedAt(Math.floor(now / 1000));

  return builder.sign(keyPair.privateKey);
}
