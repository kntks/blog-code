import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserDpopKeyPair } from "../../dpop/browser-key";
import { createBrowserDpopProof } from "../../dpop/proof";
import {
  consumeAuthorizationTransaction,
  getPendingAuthorizationTransactions,
  saveAuthorizationTransaction,
} from "./storage";
import { clearResourceServerNonces, fetchPublicResource } from "./resource";
import { clearTraceEvents, getTraceEvents } from "../trace/trace";

const mocks = vi.hoisted(() => ({
  keyPair: { privateKey: {}, publicKey: {} } as unknown as CryptoKeyPair,
  calculateJkt: vi.fn(async () => "thumbprint-value"),
  deleteAllKeys: vi.fn(async () => undefined),
  deleteKey: vi.fn(async () => undefined),
  getKey: vi.fn(
    async (): Promise<CryptoKeyPair | null> =>
      ({ privateKey: {}, publicKey: {} }) as unknown as CryptoKeyPair,
  ),
  getOrCreateKey: vi.fn(
    async () => ({ privateKey: {}, publicKey: {} }) as unknown as CryptoKeyPair,
  ),
  exchangeCode: vi.fn(),
  refreshTokens: vi.fn(),
  verifyIdToken: vi.fn(async () => ({ subject: "user-123", claims: { sub: "user-123" } })),
}));

vi.mock("../../dpop/browser-key", () => ({
  calculateBrowserDpopJkt: mocks.calculateJkt,
  deleteAllBrowserDpopKeys: mocks.deleteAllKeys,
  deleteBrowserDpopKey: mocks.deleteKey,
  getBrowserDpopKeyPair: mocks.getKey,
  getOrCreateBrowserDpopKeyPair: mocks.getOrCreateKey,
}));
vi.mock("./token-client", () => ({
  exchangePublicAuthorizationCode: mocks.exchangeCode,
  refreshPublicTokens: mocks.refreshTokens,
}));
vi.mock("./oidc", () => ({ verifyPublicIdToken: mocks.verifyIdToken }));

import {
  completePublicCallback,
  getPublicSession,
  getPublicSessionSnapshot,
  subscribePublicSession,
  logoutPublicSession,
  refreshPublicSession,
  requestPublicResource,
  startPublicLogin,
} from "./public-flow";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type StoredEntry = { key: string; value: string };
class MemorySessionStorage implements Storage {
  private readonly entries = new Map<string, string>();
  get length(): number {
    return this.entries.size;
  }
  clear(): void {
    this.entries.clear();
  }
  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.entries.delete(key);
  }
  setItem(key: string, value: string): void {
    this.entries.set(key, value);
  }
  all(): StoredEntry[] {
    return [...this.entries].map(([key, value]) => ({ key, value }));
  }
}

describe("Public Client flow", () => {
  let storage: MemorySessionStorage;
  let assignedUrl: string;
  let locationHref: string;
  let replaceState: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetAllMocks();
    clearResourceServerNonces();
    storage = new MemorySessionStorage();
    assignedUrl = "";
    locationHref = "http://localhost:5173/public";
    vi.stubGlobal("sessionStorage", storage);
    replaceState = vi.fn();
    vi.stubGlobal("window", {
      location: {
        origin: "http://localhost:5173",
        get href() {
          return locationHref;
        },
        assign(url: string) {
          assignedUrl = url;
        },
      },
      history: { replaceState },
    });
    await logoutPublicSession();
    clearTraceEvents();
    vi.clearAllMocks();
    mocks.getKey.mockResolvedValue(mocks.keyPair);
    mocks.getOrCreateKey.mockResolvedValue(mocks.keyPair);
    mocks.exchangeCode.mockResolvedValue({
      access_token: "access-secret-test-only",
      refresh_token: "refresh-secret-test-only",
      id_token: "signed-id-token",
      expires_in: 60,
      token_type: "DPoP",
    });
    mocks.refreshTokens.mockResolvedValue({
      access_token: "new-access-token",
      refresh_token: "new-refresh-token",
      expires_in: 60,
      token_type: "DPoP",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function authenticate() {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state")!;
    locationHref = `http://localhost:5173/public/callback?code=auth-code&state=${state}`;
    await completePublicCallback();
    return state;
  }

  it("publishes stable, token-free snapshots for login, refresh and logout", async () => {
    const listener = vi.fn();
    const unsubscribe = subscribePublicSession(listener);
    try {
      expect(getPublicSessionSnapshot()).toBeNull();
      await authenticate();
      const initial = getPublicSessionSnapshot();
      expect(initial).toMatchObject({ authenticated: true, subject: "user-123" });
      expect(getPublicSessionSnapshot()).toBe(initial);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(Object.keys(initial!).sort()).toEqual(["authenticated", "expiresAt", "subject"]);
      await refreshPublicSession();
      expect(getPublicSessionSnapshot()).not.toBe(initial);
      expect(listener).toHaveBeenCalledTimes(2);
      await logoutPublicSession();
      expect(getPublicSessionSnapshot()).toBeNull();
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
    }
    await logoutPublicSession();
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("deduplicates callback processing and rejects reused state without deleting the active key", async () => {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state")!;
    locationHref = `http://localhost:5173/public/callback?code=auth-code&state=${state}`;
    const first = completePublicCallback();
    expect(completePublicCallback()).toBe(first);
    await first;
    expect(mocks.exchangeCode).toHaveBeenCalledTimes(1);
    await expect(completePublicCallback()).rejects.toThrow("already used");
    expect(mocks.exchangeCode).toHaveBeenCalledTimes(1);
    expect(mocks.deleteKey).not.toHaveBeenCalledWith(state);
  });

  it.each([
    "?code=code&state=unknown",
    "?code=code",
    "?code=one&code=two&state=state",
    "?code=code&state=one&state=two",
    "?error=access_denied",
  ])("rejects invalid callback %s without exchanging tokens", async (query) => {
    locationHref = `http://localhost:5173/public/callback${query}`;
    await expect(completePublicCallback()).rejects.toThrow();
    expect(mocks.exchangeCode).not.toHaveBeenCalled();
    expect(replaceState).toHaveBeenCalled();
  });

  it("ignores a URL without OAuth callback parameters", async () => {
    expect(await completePublicCallback()).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
    expect(mocks.exchangeCode).not.toHaveBeenCalled();
  });

  it("sanitizes unexpected authorization error codes before displaying them", async () => {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state")!;
    locationHref = `http://localhost:5173/public/callback?error=secret%20value&state=${state}`;

    await expect(completePublicCallback()).rejects.toThrow(
      "Authorization failed: invalid_response",
    );
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(mocks.exchangeCode).not.toHaveBeenCalled();
    expect(storage.length).toBe(0);
  });

  it("cleans up denied and incomplete authorization transactions without exposing descriptions", async () => {
    await startPublicLogin();
    let state = new URL(assignedUrl).searchParams.get("state")!;
    locationHref = `http://localhost:5173/public/callback?error=access_denied&error_description=secret&state=${state}`;
    await expect(completePublicCallback()).rejects.toThrow("Authorization failed: access_denied");
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(storage.length).toBe(0);
    await startPublicLogin();
    state = new URL(assignedUrl).searchParams.get("state")!;
    locationHref = `http://localhost:5173/public/callback?state=${state}`;
    await expect(completePublicCallback()).rejects.toThrow("missing authorization code");
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(mocks.exchangeCode).not.toHaveBeenCalled();
  });

  it("rejects missing DPoP keys and missing ID Tokens rather than creating a session", async () => {
    await startPublicLogin();
    let state = new URL(assignedUrl).searchParams.get("state")!;
    mocks.getKey.mockResolvedValueOnce(null);
    locationHref = `http://localhost:5173/public/callback?code=code&state=${state}`;
    await expect(completePublicCallback()).rejects.toThrow("DPoP key");
    expect(mocks.exchangeCode).not.toHaveBeenCalled();
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    await startPublicLogin();
    state = new URL(assignedUrl).searchParams.get("state")!;
    mocks.exchangeCode.mockResolvedValueOnce({
      access_token: "access-token",
      expires_in: 60,
      token_type: "DPoP",
    });
    locationHref = `http://localhost:5173/public/callback?code=code&state=${state}`;
    await expect(completePublicCallback()).rejects.toThrow("ID Token");
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(getPublicSession()).toBeNull();
  });

  it("rejects expired callback state without exchanging tokens", async () => {
    const transaction = saveAuthorizationTransaction(
      "expired-state",
      "verifier",
      "nonce",
      Date.now() - 300_000,
    );
    locationHref = `http://localhost:5173/public/callback?code=code&state=${transaction.state}`;
    await expect(completePublicCallback()).rejects.toThrow("expired");
    expect(mocks.exchangeCode).not.toHaveBeenCalled();
    expect(mocks.deleteKey).toHaveBeenCalledWith(transaction.state);
  });

  it("requires login before refresh or direct resource access", async () => {
    await expect(refreshPublicSession()).rejects.toThrow("Not authenticated");
    await expect(requestPublicResource()).rejects.toThrow("Not authenticated");
    expect(mocks.refreshTokens).not.toHaveBeenCalled();
  });

  it("waits for logout cleanup before starting the next login", async () => {
    const cleanup = deferred<undefined>();
    mocks.deleteAllKeys.mockReturnValueOnce(cleanup.promise);
    const logout = logoutPublicSession();
    const login = startPublicLogin();
    await vi.waitFor(() => expect(mocks.deleteAllKeys).toHaveBeenCalledOnce());
    expect(mocks.getOrCreateKey).not.toHaveBeenCalled();
    cleanup.resolve(undefined);
    await Promise.all([logout, login]);
    expect(mocks.getOrCreateKey).toHaveBeenCalledOnce();
    expect(assignedUrl).toContain("dpop_jkt");
  });

  it("removes the transaction key when ID Token verification fails", async () => {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state")!;
    mocks.verifyIdToken.mockRejectedValueOnce(new Error("ID Token nonce mismatch"));
    locationHref = `http://localhost:5173/public/callback?code=code&state=${state}`;
    await expect(completePublicCallback()).rejects.toThrow("nonce mismatch");
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(getPublicSession()).toBeNull();
    expect(storage.length).toBe(0);
  });

  it("discards a callback token response that arrives after logout", async () => {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state")!;
    const exchange = deferred<unknown>();
    mocks.exchangeCode.mockReturnValueOnce(exchange.promise);
    locationHref = `http://localhost:5173/public/callback?code=code&state=${state}`;
    const callback = completePublicCallback();
    const rejected = expect(callback).rejects.toThrow("session ended");
    await vi.waitFor(() => expect(mocks.exchangeCode).toHaveBeenCalledOnce());
    await logoutPublicSession();
    exchange.resolve({
      access_token: "late-access",
      refresh_token: "late-refresh",
      id_token: "id",
      expires_in: 60,
    });
    await rejected;
    expect(getPublicSession()).toBeNull();
    expect(mocks.verifyIdToken).not.toHaveBeenCalled();
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(getTraceEvents().some(({ protocolStep }) => protocolStep === "token_exchange")).toBe(
      false,
    );
  });

  it("discards ID Token verification that finishes after logout", async () => {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state")!;
    const verification = deferred<{ subject: string; claims: { sub: string } }>();
    mocks.verifyIdToken.mockReturnValueOnce(verification.promise);
    locationHref = `http://localhost:5173/public/callback?code=code&state=${state}`;
    const callback = completePublicCallback();
    const rejected = expect(callback).rejects.toThrow("session ended");
    await vi.waitFor(() => expect(mocks.verifyIdToken).toHaveBeenCalledOnce());

    await logoutPublicSession();
    verification.resolve({ subject: "late-user", claims: { sub: "late-user" } });
    await rejected;
    expect(getPublicSession()).toBeNull();
    expect(mocks.deleteKey).toHaveBeenCalledWith(state);
    expect(getTraceEvents().some(({ protocolStep }) => protocolStep === "token_exchange")).toBe(
      false,
    );
  });

  it("discards login key creation that finishes after logout", async () => {
    const key = deferred<CryptoKeyPair>();
    mocks.getOrCreateKey.mockReturnValueOnce(key.promise);
    const login = startPublicLogin();
    const rejected = expect(login).rejects.toThrow("session ended");
    await vi.waitFor(() => expect(mocks.getOrCreateKey).toHaveBeenCalledOnce());
    await logoutPublicSession();
    key.resolve(mocks.keyPair);
    await rejected;
    expect(assignedUrl).toBe("");
    expect(storage.length).toBe(0);
    expect(mocks.deleteKey).toHaveBeenCalled();
  });

  it("deduplicates manual refresh and automatic refresh before resource access", async () => {
    await authenticate();
    const refresh = deferred<unknown>();
    mocks.refreshTokens.mockReturnValueOnce(refresh.promise);
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 31_000);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"sub":"user-123"}'));
    vi.stubGlobal("fetch", fetchMock);
    // Resource crypto is covered separately; this test focuses on session-level concurrency.
    const proof = vi
      .spyOn(await import("../../dpop/proof"), "createBrowserDpopProof")
      .mockResolvedValue("proof");
    try {
      const first = refreshPublicSession();
      const second = refreshPublicSession();
      const resource = requestPublicResource();
      expect(mocks.refreshTokens).toHaveBeenCalledTimes(1);
      refresh.resolve({
        access_token: "new-access",
        refresh_token: "new-refresh",
        expires_in: 60,
        token_type: "DPoP",
      });
      await Promise.all([first, second, resource]);
      expect(new Headers(fetchMock.mock.calls[0]![1]!.headers).get("Authorization")).toBe(
        "DPoP new-access",
      );
      expect(mocks.refreshTokens).toHaveBeenCalledTimes(1);
    } finally {
      proof.mockRestore();
    }
  });

  it("clears authentication immediately and rejects an in-flight refresh on logout", async () => {
    await authenticate();
    const refresh = deferred<unknown>();
    mocks.refreshTokens.mockReturnValueOnce(refresh.promise);
    const pending = refreshPublicSession();
    const rejected = expect(pending).rejects.toThrow("session ended");
    const logout = logoutPublicSession();
    expect(getPublicSession()).toBeNull();
    expect(logoutPublicSession()).toBe(logout);
    await logout;
    refresh.resolve({ access_token: "late-access", refresh_token: "late-refresh", expires_in: 60 });
    await rejected;
    expect(getPublicSession()).toBeNull();
    expect(getTraceEvents().some(({ protocolStep }) => protocolStep === "token_refresh")).toBe(
      false,
    );
  });

  it("retains the existing refresh token when a refresh response omits it", async () => {
    await authenticate();
    mocks.refreshTokens.mockResolvedValueOnce({
      access_token: "refreshed",
      expires_in: 60,
      token_type: "DPoP",
    });
    await refreshPublicSession();
    await refreshPublicSession();
    expect(mocks.refreshTokens.mock.calls.map(([token]) => token)).toEqual([
      "refresh-secret-test-only",
      "refresh-secret-test-only",
    ]);
  });

  it("does not apply an old refresh result to a replacement login session", async () => {
    await authenticate();
    const refresh = deferred<unknown>();
    mocks.refreshTokens.mockReturnValueOnce(refresh.promise);
    const pending = refreshPublicSession();
    const rejected = expect(pending).rejects.toThrow("session ended");
    mocks.verifyIdToken.mockResolvedValueOnce({
      subject: "replacement-user",
      claims: { sub: "replacement-user" },
    });
    await authenticate();
    refresh.resolve({
      access_token: "old-session-access",
      refresh_token: "old-session-refresh",
      expires_in: 1,
    });
    await rejected;
    expect(getPublicSession()).toMatchObject({ subject: "replacement-user" });
    expect(getTraceEvents().some(({ protocolStep }) => protocolStep === "token_refresh")).toBe(
      false,
    );
  });

  it("rejects a resource response that arrives after logout", async () => {
    await authenticate();
    const proof = vi
      .spyOn(await import("../../dpop/proof"), "createBrowserDpopProof")
      .mockResolvedValue("proof");
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      await logoutPublicSession();
      return new Response('{"sub":"user-123"}');
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      await expect(requestPublicResource()).rejects.toThrow("session ended");
      expect(getPublicSession()).toBeNull();
      expect(getTraceEvents().some(({ protocolStep }) => protocolStep === "resource_request")).toBe(
        false,
      );
    } finally {
      proof.mockRestore();
    }
  });

  it("cleans up transactions and all keys even when logout tracing fails", async () => {
    await authenticate();
    saveAuthorizationTransaction("pending", "verifier", "nonce");
    mocks.calculateJkt.mockRejectedValueOnce(new Error("cannot record logout"));

    await expect(logoutPublicSession()).rejects.toThrow("cannot record logout");
    expect(getPublicSession()).toBeNull();
    expect(storage.length).toBe(0);
    expect(mocks.deleteKey).toHaveBeenCalledWith("pending");
    expect(mocks.deleteAllKeys).toHaveBeenCalledOnce();
  });

  it("deletes all keys even when transaction-key cleanup fails", async () => {
    await authenticate();
    saveAuthorizationTransaction("pending", "verifier", "nonce");
    mocks.deleteKey.mockRejectedValueOnce(new Error("cannot delete individual key"));
    await expect(logoutPublicSession()).rejects.toThrow("cannot delete individual key");
    expect(getPublicSession()).toBeNull();
    expect(storage.length).toBe(0);
    expect(mocks.deleteAllKeys).toHaveBeenCalledOnce();
  });

  it("keeps multiple pending transactions in sessionStorage and consumes each state once", () => {
    const first = saveAuthorizationTransaction("state-one", "verifier-one", "nonce-one", 1_000);
    const second = saveAuthorizationTransaction("state-two", "verifier-two", "nonce-two", 1_000);

    expect(getPendingAuthorizationTransactions(2_000)).toEqual([second, first]);
    expect(consumeAuthorizationTransaction("state-one", 2_000)).toEqual(first);
    expect(consumeAuthorizationTransaction("state-one", 2_000)).toBeNull();
    expect(getPendingAuthorizationTransactions(2_000)).toEqual([second]);
    expect(first.expiresAt - first.createdAt).toBe(5 * 60 * 1000);
  });

  it("expires pending transactions after five minutes and removes their key reference", () => {
    const transaction = saveAuthorizationTransaction("expired-state", "verifier", "nonce", 10_000);

    expect(getPendingAuthorizationTransactions(transaction.expiresAt)).toEqual([]);
    expect(storage.getItem("oauth:public:expired-state")).toBeNull();
    expect(mocks.deleteKey).toHaveBeenCalledWith("expired-state");
  });

  it("binds authorization, callback, and memory-only tokens to one browser key", async () => {
    await startPublicLogin();
    const authorizationUrl = new URL(assignedUrl);
    const state = authorizationUrl.searchParams.get("state");
    expect(state).toBeTruthy();
    expect(authorizationUrl.searchParams.get("client_id")).toBe("myapp");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
      "http://localhost:5173/public/callback",
    );
    expect(authorizationUrl.searchParams.get("response_type")).toBe("code");
    expect(authorizationUrl.searchParams.get("scope")).toBe("openid profile email");
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("dpop_jkt")).toBe("thumbprint-value");
    expect(getTraceEvents()).toEqual([
      expect.objectContaining({
        actor: "browser",
        scenario: "public",
        protocolStep: "authorization_request",
        jwkThumbprint: "thumbprint-value",
      }),
    ]);

    const transaction = JSON.parse(storage.getItem(`oauth:public:${state}`) ?? "null") as Record<
      string,
      unknown
    >;
    expect(transaction).toMatchObject({ state, keyId: state });
    expect(transaction.codeVerifier).toEqual(expect.any(String));
    expect(transaction.oidcNonce).toEqual(expect.any(String));
    expect(transaction).not.toHaveProperty("accessToken");
    expect(transaction).not.toHaveProperty("refreshToken");

    locationHref = `http://localhost:5173/public/callback?code=auth-code&state=${state}`;
    const session = await completePublicCallback();
    expect(mocks.exchangeCode).toHaveBeenCalledWith(
      "auth-code",
      transaction.codeVerifier,
      mocks.keyPair,
    );
    expect(mocks.verifyIdToken).toHaveBeenCalledWith("signed-id-token", transaction.oidcNonce);
    expect(session).toMatchObject({ authenticated: true, subject: "user-123" });
    expect(storage.length).toBe(0);
    expect(
      storage
        .all()
        .map(({ value }) => value)
        .join(" "),
    ).not.toContain("access-secret-test-only");
    expect(getPublicSession()).toMatchObject({ authenticated: true, subject: "user-123" });

    await refreshPublicSession();
    expect(mocks.refreshTokens).toHaveBeenCalledWith("refresh-secret-test-only", mocks.keyPair);
    expect(
      storage
        .all()
        .map(({ value }) => value)
        .join(" "),
    ).not.toContain("new-access-token");
    const serializedTraces = JSON.stringify(getTraceEvents());
    expect(getTraceEvents().map(({ protocolStep }) => protocolStep)).toEqual([
      "authorization_request",
      "token_exchange",
      "token_refresh",
    ]);
    expect(serializedTraces).not.toMatch(
      /access-secret-test-only|refresh-secret-test-only|new-access-token|new-refresh-token|auth-code/,
    );
  });

  it("retries a nonce challenge exactly once with a fresh Proof and omits credentials", async () => {
    const proofOptions: Array<{ nonce?: string }> = [];
    const proofs: string[] = [];
    const proofFactory: typeof createBrowserDpopProof = async (options) => {
      proofOptions.push({ nonce: options.nonce });
      const proof = `proof-${proofOptions.length}`;
      proofs.push(proof);
      return proof;
    };
    const requests: RequestInit[] = [];
    const fetcher: typeof fetch = async (_input, init) => {
      requests.push(init ?? {});
      if (requests.length === 1) {
        return new Response(null, {
          status: 401,
          headers: { "WWW-Authenticate": 'DPoP error="use_dpop_nonce"', "DPoP-Nonce": "nonce-one" },
        });
      }
      return new Response('{"sub":"user-123"}', {
        status: 200,
        headers: { "Content-Type": "application/json", "DPoP-Nonce": "nonce-two" },
      });
    };

    const response = await fetchPublicResource(
      "http://localhost:8082/users/me?ignored=query",
      { method: "GET" },
      "access-token",
      mocks.keyPair as BrowserDpopKeyPair,
      fetcher,
      proofFactory,
    );

    expect(response.status).toBe(200);
    expect(requests).toHaveLength(2);
    expect(proofs).toEqual(["proof-1", "proof-2"]);
    expect(proofOptions.map(({ nonce }) => nonce)).toEqual([undefined, "nonce-one"]);
    expect(requests[0]?.credentials).toBe("omit");
    expect(new Headers(requests[1]?.headers).get("DPoP")).toBe("proof-2");
    expect(new Headers(requests[1]?.headers).get("Authorization")).toBe("DPoP access-token");
  });

  it("does not retry more than once when the Resource Server keeps challenging", async () => {
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls += 1;
      return new Response(null, {
        status: 401,
        headers: {
          "WWW-Authenticate": 'DPoP error="use_dpop_nonce"',
          "DPoP-Nonce": `nonce-${calls}`,
        },
      });
    };
    const proofFactory: typeof createBrowserDpopProof = async () => `proof-${calls}`;

    const response = await fetchPublicResource(
      "http://localhost:8082/users/me",
      {},
      "access-token",
      mocks.keyPair as BrowserDpopKeyPair,
      fetcher,
      proofFactory,
    );
    expect(response.status).toBe(401);
    expect(calls).toBe(2);
  });

  it("clears in-memory auth and browser transaction keys on logout", async () => {
    await startPublicLogin();
    const state = new URL(assignedUrl).searchParams.get("state");
    locationHref = `http://localhost:5173/public/callback?code=auth-code&state=${state}`;
    await completePublicCallback();
    expect(getPublicSession()).toMatchObject({ authenticated: true });

    await logoutPublicSession();
    expect(getPublicSession()).toBeNull();
    expect(storage.length).toBe(0);
    expect(mocks.deleteAllKeys).toHaveBeenCalledOnce();
  });
});
