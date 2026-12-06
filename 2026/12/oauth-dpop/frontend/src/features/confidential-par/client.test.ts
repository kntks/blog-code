import { afterEach, describe, expect, it, vi } from "vitest";
import {
  beginConfidentialPARLogin,
  loadConfidentialPARSession,
  logoutConfidentialPARSession,
  refreshConfidentialPARSession,
  requestConfidentialPARResource,
} from "./client";

const sessionResponse = { csrfToken: "par-csrf-memory-only", authenticated: false };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("confidential PAR browser client", () => {
  it("uses the PAR API, includes credentials, and sends only the chosen mode", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(
        jsonResponse({
          authorizationUrl:
            "http://issuer.example/authorize?client_id=par-client&request_uri=urn:opaque",
          parBindingMode: "both",
          requestUriExpiresIn: 90,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await loadConfidentialPARSession();
    await beginConfidentialPARLogin("both", false);

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://localhost:8081/api/confidential-par/session",
      expect.objectContaining({
        method: "GET",
        credentials: "include",
        cache: "no-store",
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://localhost:8081/api/confidential-par/login",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: {
          "Content-Type": "application/json",
          "X-CSRF-Token": "par-csrf-memory-only",
        },
        body: JSON.stringify({ bindingMode: "both", simulateMismatch: false }),
      }),
    );
  });

  it("shows a sanitized explanation for a combined-key mismatch", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(jsonResponse({ error: "par_binding_mismatch" }, 400));
    vi.stubGlobal("fetch", fetchMock);

    await loadConfidentialPARSession();
    await expect(beginConfidentialPARLogin("both", true)).rejects.toThrow(
      "PAR key binding mismatch: the body thumbprint and DPoP proof identify different keys.",
    );
  });

  it("shares concurrent session bootstraps", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse(sessionResponse));
    vi.stubGlobal("fetch", fetchMock);
    const first = loadConfidentialPARSession();
    const second = loadConfidentialPARSession();
    expect(first).toBe(second);
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("clears stale CSRF when bootstrap fails and allows a new bootstrap", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(jsonResponse(sessionResponse));
    vi.stubGlobal("fetch", fetchMock);
    await loadConfidentialPARSession();
    await expect(loadConfidentialPARSession()).rejects.toThrow("offline");
    await expect(beginConfidentialPARLogin("body", false)).rejects.toThrow("not initialized");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await expect(loadConfidentialPARSession()).resolves.toEqual(sessionResponse);
  });

  it.each([401, 403])("clears CSRF after %s without retrying the mutation", async (status) => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(jsonResponse({ error: "session_expired" }, status));
    vi.stubGlobal("fetch", fetchMock);
    await loadConfidentialPARSession();
    await expect(requestConfidentialPARResource()).rejects.toMatchObject({ status });
    await expect(beginConfidentialPARLogin("header", false)).rejects.toThrow("not initialized");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses refreshed CSRF and clears it on logout", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(
        jsonResponse({ ...sessionResponse, csrfToken: "refreshed-csrf", authenticated: true }),
      )
      .mockResolvedValueOnce(jsonResponse({ authenticated: false }));
    vi.stubGlobal("fetch", fetchMock);
    await loadConfidentialPARSession();
    await refreshConfidentialPARSession();
    await logoutConfidentialPARSession();
    expect(fetchMock.mock.calls[2]?.[0]).toBe("http://localhost:8081/api/confidential-par/logout");
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      credentials: "include",
      headers: { "X-CSRF-Token": "refreshed-csrf" },
    });
    await expect(requestConfidentialPARResource()).rejects.toThrow("not initialized");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("uses the server-only PAR resource endpoint with CSRF", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(jsonResponse({ sub: "demo-user", resource: "dpop-api" }));
    vi.stubGlobal("fetch", fetchMock);

    await loadConfidentialPARSession();
    await requestConfidentialPARResource();

    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "http://localhost:8081/api/confidential-par/resource",
    );
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
      headers: { "X-CSRF-Token": "par-csrf-memory-only" },
    });
  });
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
