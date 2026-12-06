import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAuthorizationTransactions,
  consumeAuthorizationTransaction,
  getPendingAuthorizationTransactions,
  OAUTH_TRANSACTION_TTL_MS,
  saveAuthorizationTransaction,
} from "./storage";

const { deleteKey } = vi.hoisted(() => ({ deleteKey: vi.fn(async (_id: string) => undefined) }));
vi.mock("../../dpop/browser-key", () => ({ deleteBrowserDpopKey: deleteKey }));

class MemoryStorage implements Storage {
  private entries = new Map<string, string>();
  get length() {
    return this.entries.size;
  }
  clear() {
    this.entries.clear();
  }
  getItem(key: string) {
    return this.entries.get(key) ?? null;
  }
  key(index: number) {
    return [...this.entries.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.entries.delete(key);
  }
  setItem(key: string, value: string) {
    this.entries.set(key, value);
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("sessionStorage", new MemoryStorage());
});
afterEach(() => vi.unstubAllGlobals());

describe("public authorization transaction storage", () => {
  it("stores only OAuth state, PKCE verifier, nonce and key metadata per state", () => {
    const first = saveAuthorizationTransaction("first", "verifier-one", "nonce-one", 1_000);
    const second = saveAuthorizationTransaction("second", "verifier-two", "nonce-two", 1_000);
    expect(JSON.parse(sessionStorage.getItem("oauth:public:first")!)).toEqual({
      state: "first",
      codeVerifier: "verifier-one",
      oidcNonce: "nonce-one",
      keyId: "first",
      createdAt: 1_000,
      expiresAt: 1_000 + OAUTH_TRANSACTION_TTL_MS,
    });
    expect(getPendingAuthorizationTransactions(2_000)).toEqual([second, first]);
    expect(consumeAuthorizationTransaction("first", 2_000)).toEqual(first);
    expect(getPendingAuthorizationTransactions(2_000)).toEqual([second]);
    expect(consumeAuthorizationTransaction("first", 2_000)).toBeNull();
  });

  it("does not delete a key for unknown or already consumed state", () => {
    expect(consumeAuthorizationTransaction("unknown", 2_000)).toBeNull();
    expect(deleteKey).not.toHaveBeenCalled();
    saveAuthorizationTransaction("active", "verifier", "nonce", 1_000);
    expect(consumeAuthorizationTransaction("active", 2_000)).not.toBeNull();
    expect(consumeAuthorizationTransaction("active", 2_000)).toBeNull();
    expect(deleteKey).not.toHaveBeenCalled();
  });

  it.each(["", "invalid JSON", "null", "{}"])(
    "consumes malformed state %j once and deletes only its transaction key",
    (raw) => {
      sessionStorage.setItem("oauth:public:state", raw);
      expect(consumeAuthorizationTransaction("state", 2_000)).toBeNull();
      expect(sessionStorage.length).toBe(0);
      expect(deleteKey).toHaveBeenCalledExactlyOnceWith("state");
      expect(consumeAuthorizationTransaction("state", 2_000)).toBeNull();
      expect(deleteKey).toHaveBeenCalledTimes(1);
    },
  );

  it("expires at exactly five minutes, not before", () => {
    const transaction = saveAuthorizationTransaction("state", "verifier", "nonce", 1_000);
    expect(getPendingAuthorizationTransactions(transaction.expiresAt - 1)).toEqual([transaction]);
    expect(consumeAuthorizationTransaction("state", transaction.expiresAt)).toBeNull();
    expect(deleteKey).toHaveBeenCalledWith("state");
    expect(sessionStorage.length).toBe(0);
  });

  it.each(["", "invalid JSON", "null", "{}"])("removes malformed state %j and its key", (raw) => {
    sessionStorage.setItem("oauth:public:state", raw);
    expect(getPendingAuthorizationTransactions(2_000)).toEqual([]);
    expect(deleteKey).toHaveBeenCalledWith("state");
    expect(sessionStorage.length).toBe(0);
  });

  it.each([
    { state: "another-state" },
    { keyId: "another-key" },
    { codeVerifier: "" },
    { oidcNonce: "" },
    { expiresAt: 999_999 },
    { createdAt: 3_000, expiresAt: 3_000 + OAUTH_TRANSACTION_TTL_MS },
  ])("rejects inconsistent or future transaction %j on both read paths", (patch) => {
    const transaction = saveAuthorizationTransaction("state", "verifier", "nonce", 1_000);
    const raw = JSON.stringify({ ...transaction, ...patch });
    sessionStorage.setItem("oauth:public:state", raw);
    expect(consumeAuthorizationTransaction("state", 2_000)).toBeNull();
    sessionStorage.setItem("oauth:public:state", raw);
    expect(getPendingAuthorizationTransactions(2_000)).toEqual([]);
    expect(deleteKey).toHaveBeenCalledWith("state");
    expect(deleteKey).not.toHaveBeenCalledWith("another-key");
  });

  it.each([
    ["", "verifier", "nonce", 1_000],
    ["state", "", "nonce", 1_000],
    ["state", "verifier", "", 1_000],
    ["state", "verifier", "nonce", Number.NaN],
    ["state", "verifier", "nonce", Number.POSITIVE_INFINITY],
  ] as const)("refuses invalid inputs before writing state", (state, verifier, nonce, now) => {
    expect(() => saveAuthorizationTransaction(state, verifier, nonce, now)).toThrow(
      "Invalid public authorization transaction",
    );
    expect(sessionStorage.length).toBe(0);
  });

  it("clears even malformed transaction keys without trusting stored keyId or deleting other state", async () => {
    saveAuthorizationTransaction("valid", "verifier", "nonce", 1_000);
    sessionStorage.setItem("oauth:public:malformed", "invalid JSON");
    sessionStorage.setItem("oauth:public:tampered", JSON.stringify({ keyId: "unrelated" }));
    sessionStorage.setItem("other-feature", "keep");
    await clearAuthorizationTransactions();
    expect(deleteKey.mock.calls.map(([id]) => id).sort()).toEqual([
      "malformed",
      "tampered",
      "valid",
    ]);
    expect(sessionStorage.length).toBe(1);
    expect(sessionStorage.getItem("other-feature")).toBe("keep");
  });

  it("removes expired state even if best-effort IndexedDB cleanup fails", async () => {
    deleteKey.mockRejectedValueOnce(new Error("IndexedDB unavailable"));
    const transaction = saveAuthorizationTransaction("expired", "verifier", "nonce", 1_000);
    expect(getPendingAuthorizationTransactions(transaction.expiresAt)).toEqual([]);
    await Promise.resolve();
    expect(sessionStorage.length).toBe(0);
  });
});
