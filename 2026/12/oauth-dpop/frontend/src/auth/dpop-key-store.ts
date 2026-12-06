const DB_NAME = "dpop-store";
const STORE_NAME = "dpop-keys";
const KEY_ID = "default";

type DpopKeyRecord = {
  id: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
};

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);

    request.onupgradeneeded = () => {
      const db = request.result;

      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, {
          keyPath: "id",
        });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function loadKeyPair(): Promise<CryptoKeyPair | null> {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).get(KEY_ID);

    request.onsuccess = () => {
      const record = request.result as DpopKeyRecord | undefined;

      if (!record) {
        resolve(null);
        return;
      }

      resolve({
        privateKey: record.privateKey,
        publicKey: record.publicKey,
      });
    };

    request.onerror = () => reject(request.error);
  });
}

async function saveKeyPair(keyPair: CryptoKeyPair): Promise<void> {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");

    tx.objectStore(STORE_NAME).put({
      id: KEY_ID,
      privateKey: keyPair.privateKey,
      publicKey: keyPair.publicKey,
    } satisfies DpopKeyRecord);

    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function createKeyPair(): Promise<CryptoKeyPair> {
  return crypto.subtle.generateKey(
    {
      name: "ECDSA",
      namedCurve: "P-256",
    },
    // private key を export 不可にする
    false,
    ["sign", "verify"],
  );
}

let keyPairPromise: Promise<CryptoKeyPair> | undefined;

export function getDpopKeyPair(): Promise<CryptoKeyPair> {
  keyPairPromise ??= (async () => {
    const existing = await loadKeyPair();

    if (existing) {
      return existing;
    }

    const created = await createKeyPair();
    await saveKeyPair(created);

    return created;
  })();

  return keyPairPromise;
}
