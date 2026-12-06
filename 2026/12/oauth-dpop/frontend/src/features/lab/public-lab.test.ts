import * as jose from "jose";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { calculateBrowserDpopJkt, createBrowserDpopKeyPair } from "../../dpop/browser-key";
import { calculateAccessTokenHash } from "../../dpop/proof";
import { clearTraceEvents, getTraceEvents } from "../trace/trace";
import { failureResult, resourceCases } from "./cases";
import { runPublicLab } from "./public-lab";

beforeEach(clearTraceEvents);
afterEach(() => vi.restoreAllMocks());

it.each(resourceCases)(
  "constructs real signed requests for $id and observes the expected protocol sequence",
  async (spec) => {
    const key = await createBrowserDpopKeyPair();
    const expectedJKT = await calculateBrowserDpopJkt(key.publicKey);
    const token = await new jose.SignJWT({ cnf: { jkt: expectedJKT } })
      .setProtectedHeader({ alg: "HS256" })
      .sign(new TextEncoder().encode("test-token-signing-key-only-for-lab"));
    const expectedATH = await calculateAccessTokenHash(token);
    const seen = new Set<string>();
    const proofs: string[] = [];
    let nonce = "";
    let nonceCount = 0;
    const fetcher = vi.fn<typeof fetch>(async (target, init) => {
      if (typeof target !== "string") throw new Error("Lab requests must use a string URL");
      expect(init).toMatchObject({
        method: "GET",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const headers = new Headers(init?.headers);
      const compact = headers.get("DPoP")!;
      proofs.push(compact);
      const header = jose.decodeProtectedHeader(compact);
      expect(header).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
      expect(header.jwk).not.toHaveProperty("d");
      const { payload } = await jose.jwtVerify(compact, await jose.importJWK(header.jwk!, "ES256"));
      const reject = (error: string, nextNonce = "") =>
        new Response("sensitive-upstream-error", {
          status: 401,
          headers: {
            "WWW-Authenticate": `DPoP error="${error}"`,
            ...(nextNonce ? { "DPoP-Nonce": nextNonce } : {}),
          },
        });
      if (headers.get("Authorization") === `Bearer ${token}`) return reject("invalid_token");
      expect(headers.get("Authorization")).toBe(`DPoP ${token}`);
      if (
        (await jose.calculateJwkThumbprint(header.jwk!)) !== expectedJKT ||
        payload.htm !== "GET" ||
        payload.htu !== target ||
        payload.ath !== expectedATH ||
        Number(payload.iat) < Date.now() / 1000 - 300 ||
        seen.has(payload.jti!)
      )
        return reject("invalid_dpop_proof");
      seen.add(payload.jti!);
      if (!target.endsWith("without-nonce")) {
        if (!nonce || payload.nonce !== nonce) {
          nonce = `secret-nonce-${++nonceCount}`;
          return reject("use_dpop_nonce", nonce);
        }
        nonce = `secret-nonce-${++nonceCount}`;
        return new Response("{}", { status: 200, headers: { "DPoP-Nonce": nonce } });
      }
      return new Response("{}", { status: 200 });
    });
    const result = await runPublicLab(
      spec.id,
      "http://localhost:8082/users/me",
      token,
      key,
      () => undefined,
      fetcher,
    );
    expect(result.matched).toBe(true);
    expect(result.responses.map((value) => value.status)).toEqual(spec.statuses);
    expect(result.responses.map((value) => value.error)).toEqual(spec.errors);
    if (spec.id === "reused-proof") expect(proofs[0]).toBe(proofs[1]);
    if (spec.id === "nonce-retry" || spec.id === "stale-nonce")
      expect(new Set(proofs).size).toBe(proofs.length);
    const traces = getTraceEvents();
    expect(traces).toHaveLength(spec.statuses.length);
    expect(traces[0]?.request.inspectionSource).toBe(
      "local lab inspection, not remote server diagnostics",
    );
    if (spec.id === "wrong-key") expect(traces[0]?.jwkThumbprint).not.toBe(traces[0]?.cnfJkt);
    if (spec.id === "wrong-ath") expect(traces[0]?.ath).not.toBe(traces[0]?.request.expectedAth);
    const serialized = JSON.stringify({ result, traces });
    expect(serialized).not.toContain(token);
    expect(serialized).not.toMatch(/sensitive-upstream-error|secret-nonce-/);
  },
);

it("does not report an unexpected success as the intended failure", () => {
  expect(failureResult("wrong-key", [{ status: 200, error: "", nonceIssued: false }]).matched).toBe(
    false,
  );
  expect(
    failureResult("nonce-retry", [{ status: 401, error: "use_dpop_nonce", nonceIssued: false }])
      .matched,
  ).toBe(false);
});

it("stops before sending if the session has ended", async () => {
  const key = await createBrowserDpopKeyPair();
  const fetcher = vi.fn<typeof fetch>();
  await expect(
    runPublicLab(
      "reused-proof",
      "http://localhost:8082/users/me",
      "token",
      key,
      () => {
        throw new Error("session ended");
      },
      fetcher,
    ),
  ).rejects.toThrow("session ended");
  expect(fetcher).not.toHaveBeenCalled();
});

it("stops without a retry when the nonce prerequisite is absent", async () => {
  const key = await createBrowserDpopKeyPair();
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
    new Response("{}", {
      status: 401,
      headers: { "WWW-Authenticate": 'DPoP error="use_dpop_nonce"' },
    }),
  );
  const result = await runPublicLab(
    "nonce-retry",
    "http://localhost:8082/users/me",
    "token",
    key,
    () => undefined,
    fetcher,
  );
  expect(result.matched).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
