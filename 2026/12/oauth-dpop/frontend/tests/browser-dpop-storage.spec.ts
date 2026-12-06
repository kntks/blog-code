import { expect, test } from "./fixtures";

// Exercise actual Web Crypto / IndexedDB structured cloning, not an in-memory IDB mock.
test("transaction keys survive reload without becoming extractable", async ({ page }) => {
  await page.goto("/");
  const created = await page.evaluate(async () => {
    const modulePath = "/src/dpop/browser-key.ts";
    const keys = await import(/* @vite-ignore */ modulePath);
    const first = await keys.getOrCreateBrowserDpopKeyPair("first-state");
    const second = await keys.getOrCreateBrowserDpopKeyPair("second-state");
    return {
      first: await keys.calculateBrowserDpopJkt(first.publicKey),
      second: await keys.calculateBrowserDpopJkt(second.publicKey),
    };
  });
  expect(created.first).not.toBe(created.second);
  await page.reload();
  const restored = await page.evaluate(async () => {
    const keysPath = "/src/dpop/browser-key.ts";
    const proofsPath = "/src/dpop/proof.ts";
    const keys = await import(/* @vite-ignore */ keysPath);
    const proofs = await import(/* @vite-ignore */ proofsPath);
    const first = await keys.getBrowserDpopKeyPair("first-state");
    const second = await keys.getBrowserDpopKeyPair("second-state");
    let exportRejected = false;
    try {
      await crypto.subtle.exportKey("jwk", first.privateKey);
    } catch {
      exportRejected = true;
    }
    const proof = await proofs.createBrowserDpopProof({
      keyPair: first,
      url: "http://localhost:8082/users/me?ignored=yes#fragment",
      method: "get",
    });
    const [header, payload, signature] = proof.split(".");
    const decode = (value: string) =>
      Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (character) =>
        character.charCodeAt(0),
      );
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      first.publicKey,
      decode(signature),
      new TextEncoder().encode(`${header}.${payload}`),
    );
    return {
      first: await keys.calculateBrowserDpopJkt(first.publicKey),
      second: await keys.calculateBrowserDpopJkt(second.publicKey),
      privateExtractable: first.privateKey.extractable,
      exportRejected,
      verified,
      header: JSON.parse(new TextDecoder().decode(decode(header))),
      payload: JSON.parse(new TextDecoder().decode(decode(payload))),
    };
  });
  expect(restored).toMatchObject({
    ...created,
    privateExtractable: false,
    exportRejected: true,
    verified: true,
    header: { typ: "dpop+jwt", alg: "ES256" },
    payload: { htm: "GET", htu: "http://localhost:8082/users/me" },
  });
  expect(restored.header.jwk).not.toHaveProperty("d");
});

test("concurrent creation never replaces the key already bound to a state", async ({ page }) => {
  await page.goto("/");
  const thumbprints = await page.evaluate(async () => {
    const modulePath = "/src/dpop/browser-key.ts";
    const keys = await import(/* @vite-ignore */ modulePath);
    const pairs = await Promise.all(
      Array.from({ length: 5 }, () => keys.getOrCreateBrowserDpopKeyPair("same-state")),
    );
    pairs.push(await keys.getBrowserDpopKeyPair("same-state"));
    return Promise.all(pairs.map((pair) => keys.calculateBrowserDpopJkt(pair.publicKey)));
  });
  expect(new Set(thumbprints).size).toBe(1);
});

test("rejects malformed and extractable private keys stored in IndexedDB", async ({ page }) => {
  await page.goto("/");
  const errors = await page.evaluate(async () => {
    const modulePath = "/src/dpop/browser-key.ts";
    const keys = await import(/* @vite-ignore */ modulePath);
    await keys.getOrCreateBrowserDpopKeyPair("initialize-store");
    const extractable = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"],
    );
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("oauth-dpop-public", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction("transaction-keys", "readwrite");
        tx.objectStore("transaction-keys").put({ id: "extractable", ...extractable });
        tx.objectStore("transaction-keys").put({ id: "malformed", privateKey: {} });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onabort = () => {
          db.close();
          reject(tx.error);
        };
      };
    });
    const errors: string[] = [];
    for (const state of ["extractable", "malformed"]) {
      for (const getter of [keys.getBrowserDpopKeyPair, keys.getOrCreateBrowserDpopKeyPair]) {
        try {
          await getter(state);
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
    }
    return errors;
  });
  expect(errors).toEqual(
    Array(4).fill("Stored DPoP key does not meet the non-extractable ES256 requirement"),
  );
});

test("five-minute expiry and explicit cleanup delete actual IndexedDB transaction keys", async ({
  page,
}) => {
  await page.goto("/");
  await page.evaluate(async () => {
    const keysPath = "/src/dpop/browser-key.ts";
    const storagePath = "/src/features/public/storage.ts";
    const keys = await import(/* @vite-ignore */ keysPath);
    const storage = await import(/* @vite-ignore */ storagePath);
    await keys.getOrCreateBrowserDpopKeyPair("expired");
    await keys.getOrCreateBrowserDpopKeyPair("pending");
    storage.saveAuthorizationTransaction("expired", "verifier", "nonce", 1_000);
    storage.saveAuthorizationTransaction("pending", "verifier", "nonce", 2_000);
    storage.getPendingAuthorizationTransactions(1_000 + storage.OAUTH_TRANSACTION_TTL_MS);
  });
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const modulePath = "/src/dpop/browser-key.ts";
        const keys = await import(/* @vite-ignore */ modulePath);
        return (await keys.getBrowserDpopKeyPair("expired")) === null;
      }),
    )
    .toBe(true);
  const remaining = await page.evaluate(async () => {
    const keysPath = "/src/dpop/browser-key.ts";
    const storagePath = "/src/features/public/storage.ts";
    const keys = await import(/* @vite-ignore */ keysPath);
    const storage = await import(/* @vite-ignore */ storagePath);
    const pendingExists = (await keys.getBrowserDpopKeyPair("pending")) !== null;
    await storage.clearAuthorizationTransactions();
    const deleted = (await keys.getBrowserDpopKeyPair("pending")) === null;
    await keys.getOrCreateBrowserDpopKeyPair("orphan");
    await keys.deleteAllBrowserDpopKeys();
    return {
      pendingExists,
      deleted,
      orphan: await keys.getBrowserDpopKeyPair("orphan"),
      stateEntries: Object.keys(sessionStorage).filter((key) => key.startsWith("oauth:public:")),
    };
  });
  expect(remaining).toEqual({ pendingExists: true, deleted: true, orphan: null, stateEntries: [] });
});
