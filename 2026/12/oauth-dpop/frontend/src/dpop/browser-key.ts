import * as jose from "jose";

const DATABASE_NAME = "oauth-dpop-public";
const DATABASE_VERSION = 1;
const KEY_STORE_NAME = "transaction-keys";

export type BrowserDpopKeyPair = CryptoKeyPair;

type StoredKeyPair = {
  id: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
};

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KEY_STORE_NAME)) {
        db.createObjectStore(KEY_STORE_NAME, { keyPath: "id" });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Unable to open DPoP key storage"));
    request.onblocked = () => reject(new Error("DPoP key storage upgrade is blocked"));
  });
}

function isExpectedKeyPair(value: unknown): value is BrowserDpopKeyPair {
  if (!value || typeof value !== "object") return false;
  const keyPair = value as Partial<BrowserDpopKeyPair>;
  if (!(keyPair.privateKey instanceof CryptoKey) || !(keyPair.publicKey instanceof CryptoKey)) {
    return false;
  }
  const privateAlgorithm = keyPair.privateKey.algorithm as EcKeyAlgorithm;
  const publicAlgorithm = keyPair.publicKey.algorithm as EcKeyAlgorithm;
  return (
    keyPair.privateKey.type === "private" &&
    keyPair.publicKey.type === "public" &&
    !keyPair.privateKey.extractable &&
    keyPair.publicKey.extractable &&
    privateAlgorithm.name === "ECDSA" &&
    privateAlgorithm.namedCurve === "P-256" &&
    publicAlgorithm.name === "ECDSA" &&
    publicAlgorithm.namedCurve === "P-256" &&
    keyPair.privateKey.usages.includes("sign") &&
    keyPair.publicKey.usages.includes("verify")
  );
}

function requestValue<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("DPoP key storage request failed"));
  });
}

async function readKeyPair(id: string): Promise<BrowserDpopKeyPair | null> {
  const db = await openDatabase();
  try {
    const record = await requestValue<StoredKeyPair | undefined>(
      db.transaction(KEY_STORE_NAME, "readonly").objectStore(KEY_STORE_NAME).get(id),
    );
    if (!record) return null;
    if (!isExpectedKeyPair(record)) {
      throw new Error("Stored DPoP key does not meet the non-extractable ES256 requirement");
    }
    return { privateKey: record.privateKey, publicKey: record.publicKey };
  } finally {
    db.close();
  }
}

async function writeKeyPair(id: string, keyPair: BrowserDpopKeyPair): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE_NAME, "readwrite");
      // A concurrent caller must not replace the key already bound to this state.
      tx.objectStore(KEY_STORE_NAME).add({ id, ...keyPair } satisfies StoredKeyPair);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new Error("Saving the DPoP key was aborted"));
    });
  } finally {
    db.close();
  }
}

export async function createBrowserDpopKeyPair(): Promise<BrowserDpopKeyPair> {
  const keyPair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ])) as BrowserDpopKeyPair;

  if (!isExpectedKeyPair(keyPair)) {
    throw new Error("The browser did not create a non-extractable ES256 key pair");
  }
  return keyPair;
}

export async function getOrCreateBrowserDpopKeyPair(id: string): Promise<BrowserDpopKeyPair> {
  const existing = await readKeyPair(id);
  if (existing) return existing;

  const keyPair = await createBrowserDpopKeyPair();
  try {
    await writeKeyPair(id, keyPair);
    return keyPair;
  } catch (error) {
    if (error instanceof DOMException && error.name === "ConstraintError") {
      const stored = await readKeyPair(id);
      if (stored) return stored;
    }
    throw error;
  }
}

export async function getBrowserDpopKeyPair(id: string): Promise<BrowserDpopKeyPair | null> {
  return readKeyPair(id);
}

export async function deleteBrowserDpopKey(id: string): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE_NAME, "readwrite");
      tx.objectStore(KEY_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Unable to delete DPoP key"));
      tx.onabort = () => reject(tx.error ?? new Error("Deleting the DPoP key was aborted"));
    });
  } finally {
    db.close();
  }
}

export async function deleteAllBrowserDpopKeys(): Promise<void> {
  const db = await openDatabase();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(KEY_STORE_NAME, "readwrite");
      tx.objectStore(KEY_STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("Unable to clear DPoP keys"));
      tx.onabort = () => reject(tx.error ?? new Error("Clearing DPoP keys was aborted"));
    });
  } finally {
    db.close();
  }
}

export async function calculateBrowserDpopJkt(publicKey: CryptoKey): Promise<string> {
  return jose.calculateJwkThumbprint(publicKey, "sha256");
}
