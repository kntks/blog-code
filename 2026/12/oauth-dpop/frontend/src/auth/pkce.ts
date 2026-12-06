import * as jose from "jose";

export function createCodeVerifier(): string {
  const random = crypto.getRandomValues(new Uint8Array(32));

  return jose.base64url.encode(random);
}

export async function createCodeChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);

  const digest = await crypto.subtle.digest("SHA-256", data);

  return jose.base64url.encode(new Uint8Array(digest));
}

export function createState(): string {
  return jose.base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
}
