import { describe, expect, it } from "vitest";
import * as jose from "jose";
import { calculateBrowserDpopJkt, createBrowserDpopKeyPair } from "./browser-key";
import { calculateAccessTokenHash, createBrowserDpopProof, normalizeDpopHtu } from "./proof";

describe("browser DPoP keys and proofs", () => {
  it("calculates an RFC 7638 thumbprint from only the public key coordinates", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    const jwk = await jose.exportJWK(keyPair.publicKey);
    const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
    expect(await calculateBrowserDpopJkt(keyPair.publicKey)).toBe(
      jose.base64url.encode(new Uint8Array(digest)),
    );
  });

  it("uses SHA-256 and unpadded base64url for ath", async () => {
    expect(await calculateAccessTokenHash("abc")).toBe(
      "ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0",
    );
  });

  it.each([
    ["HTTP://LOCALHOST:80/resource?q=ignored#fragment", "http://localhost/resource"],
    ["https://example.com:443", "https://example.com/"],
    ["http://localhost:8082/a/../users/me?x=1", "http://localhost:8082/users/me"],
  ])("normalizes htu %s", (url, expected) => {
    expect(normalizeDpopHtu(url)).toBe(expected);
  });

  it("creates fresh jti and omits ath and nonce for token requests", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    const options = { keyPair, url: "http://localhost:8080/token", method: "post" };
    const before = Math.floor(Date.now() / 1000);
    const proofs = await Promise.all([
      createBrowserDpopProof(options),
      createBrowserDpopProof(options),
    ]);
    const payloads = await Promise.all(
      proofs.map(async (proof) => {
        const { payload } = await jose.jwtVerify(proof, keyPair.publicKey, {
          algorithms: ["ES256"],
        });
        expect(payload).toMatchObject({ htm: "POST", htu: options.url });
        expect(payload).not.toHaveProperty("ath");
        expect(payload).not.toHaveProperty("nonce");
        expect(payload.iat).toBeGreaterThanOrEqual(before);
        expect(payload.iat).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
        expect(payload.jti).toEqual(expect.any(String));
        return payload;
      }),
    );
    expect(payloads[0]!.jti).not.toBe(payloads[1]!.jti);
  });

  it("generates a non-extractable ES256 private key and signs a request-bound Proof", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    expect(keyPair.privateKey.algorithm).toMatchObject({ name: "ECDSA", namedCurve: "P-256" });
    expect(keyPair.privateKey.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("pkcs8", keyPair.privateKey)).rejects.toThrow();

    const publicJwk = await jose.exportJWK(keyPair.publicKey);
    expect(publicJwk).not.toHaveProperty("d");

    const proof = await createBrowserDpopProof({
      keyPair,
      url: "http://localhost:8082/users/me?ignored=yes#fragment",
      method: "get",
      accessToken: "opaque-access-token",
      nonce: "resource-nonce",
      now: 1_700_000_000_000,
      jti: "unique-proof-id",
    });
    const { payload, protectedHeader } = await jose.jwtVerify(proof, keyPair.publicKey, {
      algorithms: ["ES256"],
    });

    expect(protectedHeader).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
    expect(protectedHeader.jwk).not.toHaveProperty("d");
    expect(payload).toMatchObject({
      htm: "GET",
      htu: "http://localhost:8082/users/me",
      nonce: "resource-nonce",
      jti: "unique-proof-id",
      iat: 1_700_000_000,
    });
    expect(payload.ath).toBe(
      jose.base64url.encode(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new TextEncoder().encode("opaque-access-token")),
        ),
      ),
    );
  });
});
