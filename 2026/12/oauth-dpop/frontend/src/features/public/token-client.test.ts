import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as jose from "jose";
import { authConfig } from "../../auth/config";
import { createBrowserDpopKeyPair } from "../../dpop/browser-key";
import { exchangePublicAuthorizationCode, refreshPublicTokens } from "./token-client";

const validResponse = {
  access_token: "access-token",
  refresh_token: "refresh-token",
  id_token: "id-token",
  expires_in: 60,
  token_type: "DPoP",
};
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("window", { location: { origin: "http://localhost:5173" } });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function jsonResponse(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

describe("public DPoP token client", () => {
  it("binds code exchange and refresh to the same key with fresh signed Proofs and no credentials", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    fetchMock.mockImplementation(async () => jsonResponse(validResponse));
    expect(await exchangePublicAuthorizationCode("auth-code", "pkce-verifier", keyPair)).toEqual(
      validResponse,
    );
    expect(await refreshPublicTokens("refresh-token", keyPair)).toEqual(validResponse);
    const payloads: jose.JWTPayload[] = [];
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).toBe(authConfig.tokenEndpoint);
      expect(init).toMatchObject({
        method: "POST",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
      const headers = new Headers(init!.headers);
      expect(headers.get("Authorization")).toBeNull();
      expect(headers.get("Content-Type")).toBe("application/x-www-form-urlencoded");
      const { payload, protectedHeader } = await jose.jwtVerify(
        headers.get("DPoP")!,
        keyPair.publicKey,
      );
      expect(protectedHeader).toMatchObject({ typ: "dpop+jwt", alg: "ES256" });
      expect(protectedHeader.jwk).not.toHaveProperty("d");
      expect(payload).toMatchObject({ htm: "POST", htu: authConfig.tokenEndpoint });
      expect(payload).not.toHaveProperty("ath");
      expect(payload).not.toHaveProperty("nonce");
      payloads.push(payload);
    }
    expect(payloads[0]!.jti).not.toBe(payloads[1]!.jti);
    expect(Object.fromEntries(fetchMock.mock.calls[0]![1]!.body as URLSearchParams)).toEqual({
      grant_type: "authorization_code",
      client_id: authConfig.clientId,
      code: "auth-code",
      redirect_uri: authConfig.redirectUri,
      code_verifier: "pkce-verifier",
    });
    expect(Object.fromEntries(fetchMock.mock.calls[1]![1]!.body as URLSearchParams)).toEqual({
      grant_type: "refresh_token",
      client_id: authConfig.clientId,
      refresh_token: "refresh-token",
    });
  });

  it.each([
    null,
    {},
    { ...validResponse, access_token: "" },
    { ...validResponse, token_type: "Bearer" },
    { ...validResponse, expires_in: 0 },
    { ...validResponse, expires_in: -1 },
    { ...validResponse, expires_in: "60" },
    { ...validResponse, refresh_token: 123 },
    { ...validResponse, refresh_token: "" },
    { ...validResponse, id_token: {} },
  ])("rejects an invalid token response %j", async (payload) => {
    fetchMock.mockResolvedValue(jsonResponse(payload));
    await expect(
      refreshPublicTokens("refresh-token", await createBrowserDpopKeyPair()),
    ).rejects.toThrow("invalid DPoP token response");
  });

  it("accepts optional token fields being omitted on refresh", async () => {
    const payload = { access_token: "new-token", expires_in: 60, token_type: "DPoP" };
    fetchMock.mockResolvedValue(jsonResponse(payload));
    expect(await refreshPublicTokens("refresh-token", await createBrowserDpopKeyPair())).toEqual(
      payload,
    );
  });

  it("does not implement Authorization Server nonce retry for Keycloak", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: "use_dpop_nonce" }, 400, { "DPoP-Nonce": "unsupported-as-nonce" }),
    );
    await expect(
      refreshPublicTokens("refresh-token", await createBrowserDpopKeyPair()),
    ).rejects.toThrow("use_dpop_nonce");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not expose arbitrary server error descriptions", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(
        {
          error: "invalid_grant",
          error_description: "secret refresh-token and auth-code",
        },
        400,
      ),
    );
    await expect(
      refreshPublicTokens("refresh-token", await createBrowserDpopKeyPair()),
    ).rejects.toThrow("Token endpoint rejected the request: invalid_grant");
  });

  it("handles non-JSON errors and success bodies without retrying", async () => {
    const keyPair = await createBrowserDpopKeyPair();
    fetchMock.mockResolvedValueOnce(new Response("not JSON", { status: 502 }));
    await expect(refreshPublicTokens("refresh-token", keyPair)).rejects.toThrow("HTTP 502");
    fetchMock.mockResolvedValueOnce(new Response("not JSON", { status: 200 }));
    await expect(refreshPublicTokens("refresh-token", keyPair)).rejects.toThrow(
      "invalid DPoP token response",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
