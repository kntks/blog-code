import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let client: typeof import("./client");
const sessionResponse = {
  csrfToken: "csrf-memory-only",
  authenticated: false,
  traces: [],
};

beforeEach(async () => {
  vi.resetModules();
  client = await import("./client");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("confidential BFF browser client", () => {
  it("uses credentialed no-store requests and keeps CSRF only in module memory", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(jsonResponse({ authorizationUrl: "http://issuer.example/auth" }));
    vi.stubGlobal("fetch", fetchMock);

    await client.loadConfidentialSession();
    await client.beginConfidentialLogin();

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://localhost:8081/api/confidential/session",
      expect.objectContaining({ method: "GET", credentials: "include", cache: "no-store" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://localhost:8081/api/confidential/login",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": "csrf-memory-only" },
        body: "{}",
      }),
    );
  });

  it("requires an initialized session and clears CSRF on logout", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(jsonResponse({ authenticated: false }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(client.beginConfidentialLogin()).rejects.toThrow("session is not initialized");
    expect(fetchMock).not.toHaveBeenCalled();
    await client.loadConfidentialSession();
    await client.logoutConfidentialSession();
    await expect(client.requestConfidentialResource()).rejects.toThrow(
      "session is not initialized",
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shares concurrent bootstrap requests so CSRF matches a single cookie", async () => {
    let resolve!: (response: Response) => void;
    const fetchMock = vi.fn<typeof fetch>().mockReturnValue(
      new Promise<Response>((complete) => {
        resolve = complete;
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const first = client.loadConfidentialSession();
    const second = client.loadConfidentialSession();
    expect(first).toBe(second);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(jsonResponse(sessionResponse));
    expect(await first).toEqual(sessionResponse);
    expect(await second).toEqual(sessionResponse);
  });

  it("can retry bootstrap after a network failure without retaining old CSRF", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(jsonResponse({ ...sessionResponse, csrfToken: "replacement-csrf" }))
      .mockResolvedValueOnce(jsonResponse({ resource: "dpop-api" }));
    vi.stubGlobal("fetch", fetchMock);
    await client.loadConfidentialSession();
    await expect(client.loadConfidentialSession()).rejects.toThrow("offline");
    await expect(client.requestConfidentialResource()).rejects.toThrow(
      "session is not initialized",
    );
    await client.loadConfidentialSession();
    await client.requestConfidentialResource();
    expect(fetchMock).toHaveBeenLastCalledWith(
      "http://localhost:8081/api/confidential/resource",
      expect.objectContaining({
        headers: expect.objectContaining({ "X-CSRF-Token": "replacement-csrf" }),
      }),
    );
  });

  it.each([401, 403])(
    "clears stale CSRF after HTTP %s and does not retry mutations",
    async (status) => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(jsonResponse(sessionResponse))
        .mockResolvedValueOnce(jsonResponse({ error: "session_expired" }, status));
      vi.stubGlobal("fetch", fetchMock);
      await client.loadConfidentialSession();
      await expect(client.refreshConfidentialSession()).rejects.toMatchObject({
        name: "BffRequestError",
        status,
        message: "session expired",
      });
      await expect(client.refreshConfidentialSession()).rejects.toThrow(
        "session is not initialized",
      );
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("uses refreshed session metadata and credentialed CSRF for every mutation", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(
        jsonResponse({ ...sessionResponse, authenticated: true, csrfToken: "refreshed-csrf" }),
      )
      .mockResolvedValueOnce(jsonResponse({ resource: "dpop-api" }))
      .mockResolvedValueOnce(jsonResponse({ authenticated: false }));
    vi.stubGlobal("fetch", fetchMock);
    await client.loadConfidentialSession();
    const refreshed = await client.refreshConfidentialSession();
    expect(refreshed.authenticated).toBe(true);
    await client.requestConfidentialResource();
    await client.logoutConfidentialSession();
    for (const [, options] of fetchMock.mock.calls.slice(1)) {
      expect(options).toMatchObject({ method: "POST", credentials: "include", cache: "no-store" });
    }
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toEqual({
      "Content-Type": "application/json",
      "X-CSRF-Token": "refreshed-csrf",
    });
  });

  it("handles non-JSON errors without exposing response bodies", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse(sessionResponse))
      .mockResolvedValueOnce(new Response("provider secret diagnostic", { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    await client.loadConfidentialSession();
    await expect(client.requestConfidentialResource()).rejects.toThrow("BFF request failed (502)");
  });
});

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
