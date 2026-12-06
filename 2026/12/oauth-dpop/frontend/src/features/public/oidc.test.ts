import { beforeAll, describe, expect, it, vi } from "vitest";
import * as jose from "jose";
import { authConfig } from "../../auth/config";
import { verifyPublicIdToken } from "./oidc";

const { resolveKey } = vi.hoisted(() => ({ resolveKey: vi.fn() }));
vi.mock("jose", async (importOriginal) => ({
  ...(await importOriginal<typeof import("jose")>()),
  createRemoteJWKSet: () => resolveKey,
}));

let signingKey: CryptoKey;
beforeAll(async () => {
  const keyPair = await jose.generateKeyPair("RS256");
  signingKey = keyPair.privateKey;
  resolveKey.mockResolvedValue(keyPair.publicKey);
});

async function idToken(patch: jose.JWTPayload = {}, key = signingKey): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new jose.SignJWT({
    iss: authConfig.issuer,
    aud: authConfig.clientId,
    sub: "user-123",
    nonce: "expected-nonce",
    iat: now,
    exp: now + 60,
    ...patch,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .sign(key);
}

describe("Public Client ID Token verification", () => {
  it("verifies the signature, issuer, audience, expiry and transaction nonce", async () => {
    const identity = await verifyPublicIdToken(await idToken(), "expected-nonce");
    expect(identity).toMatchObject({ subject: "user-123", claims: { nonce: "expected-nonce" } });
  });

  it.each([
    { iss: "http://wrong-issuer" },
    { aud: "wrong-client" },
    { exp: 1 },
    { nonce: "wrong-nonce" },
    { nonce: undefined },
    { sub: undefined },
    { sub: "" },
    { exp: undefined },
    { iat: undefined },
  ])("rejects invalid claims %j", async (patch) => {
    await expect(verifyPublicIdToken(await idToken(patch), "expected-nonce")).rejects.toThrow();
  });

  it("rejects a signature made by a different key", async () => {
    const otherKeyPair = await jose.generateKeyPair("RS256");
    await expect(
      verifyPublicIdToken(await idToken({}, otherKeyPair.privateKey), "expected-nonce"),
    ).rejects.toThrow();
  });
});
