import { beforeEach, describe, expect, it, vi } from "vitest";
import * as jose from "jose";
import { createBrowserDpopKeyPair } from "../../dpop/browser-key";
import { calculateAccessTokenHash } from "../../dpop/proof";
import { clearResourceServerNonces, fetchPublicResource } from "./resource";

beforeEach(() => clearResourceServerNonces());
const url = "http://localhost:8082/users/me?query=ignored#fragment";
const token = "access-token";
function challenge(nonce: string): Response {
  return new Response(null, {
    status: 401,
    headers: {
      "WWW-Authenticate": 'DPoP error="use_dpop_nonce"',
      "DPoP-Nonce": nonce,
    },
  });
}

describe("public Resource Server requests", () => {
  it("retries once with a fresh signed Proof and carries rotated nonces into the next request", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(challenge("nonce-one"))
      .mockResolvedValueOnce(new Response(null, { headers: { "DPoP-Nonce": "nonce-two" } }))
      .mockResolvedValueOnce(new Response(null));
    const init = {
      method: "post",
      body: "same-body",
      credentials: "include" as const,
      headers: { Authorization: "Bearer wrong-token", DPoP: "old-proof" },
    };
    await fetchPublicResource(url, init, token, keyPair, fetcher);
    await fetchPublicResource(url, init, token, keyPair, fetcher);
    const payloads: jose.JWTPayload[] = [];
    for (const [, request] of fetcher.mock.calls) {
      expect(request).toMatchObject({
        method: "POST",
        body: "same-body",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const headers = new Headers(request!.headers);
      expect(headers.get("Authorization")).toBe(`DPoP ${token}`);
      const { payload } = await jose.jwtVerify(headers.get("DPoP")!, keyPair.publicKey);
      expect(payload).toMatchObject({
        htm: "POST",
        htu: "http://localhost:8082/users/me",
        ath: await calculateAccessTokenHash(token),
      });
      payloads.push(payload);
    }
    expect(payloads.map((payload) => payload.nonce)).toEqual([undefined, "nonce-one", "nonce-two"]);
    expect(new Set(payloads.map((payload) => payload.jti)).size).toBe(3);
    expect(init.headers).toEqual({ Authorization: "Bearer wrong-token", DPoP: "old-proof" });
  });

  it.each([
    [403, 'DPoP error="use_dpop_nonce"', "nonce"],
    [401, 'DPoP error="invalid_dpop_proof"', "nonce"],
    [401, 'Bearer error="use_dpop_nonce"', "nonce"],
    [401, 'DPoP error="use_dpop_nonce"', ""],
    [401, "", "nonce"],
  ] as const)("does not retry non-challenges (%s, %s)", async (status, authenticate, nonce) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(null, {
        status,
        headers: { "WWW-Authenticate": authenticate, "DPoP-Nonce": nonce },
      }),
    );
    const response = await fetchPublicResource(
      url,
      {},
      token,
      await createBrowserDpopKeyPair(),
      fetcher,
    );
    expect(response.status).toBe(status);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("returns the second challenge rather than looping", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => challenge("nonce"));
    const response = await fetchPublicResource(
      url,
      {},
      token,
      await createBrowserDpopKeyPair(),
      fetcher,
    );
    expect(response.status).toBe(401);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("isolates nonce state by Resource Server origin and DPoP key", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    const otherKeyPair = await createBrowserDpopKeyPair();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { headers: { "DPoP-Nonce": "first-key-nonce" } }))
      .mockImplementation(async () => new Response(null));
    await fetchPublicResource(url, {}, token, keyPair, fetcher);
    await fetchPublicResource(url, {}, token, otherKeyPair, fetcher);
    await fetchPublicResource("http://localhost:8083/users/me", {}, token, keyPair, fetcher);
    await fetchPublicResource(url, {}, token, keyPair, fetcher);
    const nonces = fetcher.mock.calls.map(
      ([, request]) => jose.decodeJwt(new Headers(request!.headers).get("DPoP")!).nonce,
    );
    expect(nonces).toEqual([undefined, undefined, undefined, "first-key-nonce"]);
  });

  it("does not send a request when cleanup occurs during Proof generation", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    const fetcher = vi.fn<typeof fetch>();
    const proofFactory = vi.fn(async () => {
      clearResourceServerNonces();
      return "proof-from-ended-session";
    });

    await expect(
      fetchPublicResource(url, {}, token, keyPair, fetcher, proofFactory),
    ).rejects.toThrow("The resource session ended");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("does not retry or cache a late nonce challenge after cleanup", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    const fetcher = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => {
        clearResourceServerNonces();
        return challenge("late-nonce");
      })
      .mockImplementation(async () => new Response(null));
    expect((await fetchPublicResource(url, {}, token, keyPair, fetcher)).status).toBe(401);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await fetchPublicResource(url, {}, token, keyPair, fetcher);
    const request = fetcher.mock.calls[1]![1]!;
    expect(jose.decodeJwt(new Headers(request.headers).get("DPoP")!)).not.toHaveProperty("nonce");
  });
});
