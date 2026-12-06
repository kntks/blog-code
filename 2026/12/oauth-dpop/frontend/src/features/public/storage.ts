import { deleteBrowserDpopKey } from "../../dpop/browser-key";

export const OAUTH_TRANSACTION_TTL_MS = 5 * 60 * 1000;
const OAUTH_STORAGE_PREFIX = "oauth:public:";

export type PublicAuthorizationTransaction = {
  state: string;
  codeVerifier: string;
  oidcNonce: string;
  keyId: string;
  createdAt: number;
  expiresAt: number;
};

// state ごとにトランザクションの保存先を決める。
// 固定キーに上書きすると、複数の認可要求を同時に保持できないため。
function storageKey(state: string): string {
  return `${OAUTH_STORAGE_PREFIX}${state}`;
}

// 無効なトランザクションの鍵を、読み取りを止めずに削除する。
// IndexedDB の削除失敗で、他の有効なトランザクションまで読めなくしないため。
function removeKeyQuietly(id: string): void {
  void deleteBrowserDpopKey(id).catch(() => undefined);
}

// 保存データの型、鍵と state の対応、固定 TTL を確認する。
// sessionStorage の値を信頼すると、書き換えられた鍵 ID や期限を受け入れるため。
function isTransaction(value: unknown): value is PublicAuthorizationTransaction {
  if (!value || typeof value !== "object") return false;
  const transaction = value as Partial<PublicAuthorizationTransaction>;
  return (
    typeof transaction.state === "string" &&
    transaction.state.length > 0 &&
    typeof transaction.codeVerifier === "string" &&
    transaction.codeVerifier.length > 0 &&
    typeof transaction.oidcNonce === "string" &&
    transaction.oidcNonce.length > 0 &&
    typeof transaction.keyId === "string" &&
    transaction.keyId === transaction.state &&
    typeof transaction.createdAt === "number" &&
    Number.isFinite(transaction.createdAt) &&
    typeof transaction.expiresAt === "number" &&
    Number.isFinite(transaction.expiresAt) &&
    transaction.expiresAt === transaction.createdAt + OAUTH_TRANSACTION_TTL_MS
  );
}

// この機能の保存キーだけを、既存の逆順で列挙する。
// 削除しながら前方へ走査すると、添字がずれてレコードを読み飛ばすため。
function authorizationStorageKeys(): string[] {
  const keys: string[] = [];
  for (let index = sessionStorage.length - 1; index >= 0; index -= 1) {
    const key = sessionStorage.key(index);
    if (key?.startsWith(OAUTH_STORAGE_PREFIX)) keys.push(key);
  }
  return keys;
}

// JSON と保存先の対応を検証し、不正なレコードは null として返す。
// JSON として読めても、別の state のレコードを受け入れてはいけないため。
function parseTransaction(raw: string | null, key: string): PublicAuthorizationTransaction | null {
  let value: unknown;
  try {
    value = raw === null ? null : JSON.parse(raw);
  } catch {
    return null;
  }
  return isTransaction(value) && key === storageKey(value.state) ? value : null;
}

// 期限内で、未来に作成された値でないことを確認する。
// 有効期限だけの比較では、未来の createdAt を持つレコードも通ってしまうため。
function isTransactionCurrent(transaction: PublicAuthorizationTransaction, now: number): boolean {
  return !(transaction.expiresAt <= now || transaction.createdAt > now);
}

// 認可要求をコールバックで照合するための情報を保存する。
// access token や refresh token は sessionStorage に永続化せず、メモリーだけで保持するため。
export function saveAuthorizationTransaction(
  state: string,
  codeVerifier: string,
  oidcNonce: string,
  now = Date.now(),
): PublicAuthorizationTransaction {
  const transaction: PublicAuthorizationTransaction = {
    state,
    codeVerifier,
    oidcNonce,
    keyId: state,
    createdAt: now,
    expiresAt: now + OAUTH_TRANSACTION_TTL_MS,
  };
  if (!isTransaction(transaction)) {
    throw new Error("Invalid public authorization transaction");
  }
  sessionStorage.setItem(storageKey(state), JSON.stringify(transaction));
  return transaction;
}

// 有効な認可要求を返し、不正・期限切れのレコードと対応する鍵を掃除する。
// 未完了の要求を残し続けると、使われない DPoP 鍵も蓄積するため。
export function getPendingAuthorizationTransactions(
  now = Date.now(),
): PublicAuthorizationTransaction[] {
  const pending: PublicAuthorizationTransaction[] = [];
  const expiredKeyIds: string[] = [];

  for (const key of authorizationStorageKeys()) {
    const transaction = parseTransaction(sessionStorage.getItem(key), key);
    if (!transaction) {
      sessionStorage.removeItem(key);
      removeKeyQuietly(key.slice(OAUTH_STORAGE_PREFIX.length));
      continue;
    }
    if (!isTransactionCurrent(transaction, now)) {
      sessionStorage.removeItem(key);
      expiredKeyIds.push(transaction.keyId);
      continue;
    }
    pending.push(transaction);
  }

  for (const keyId of expiredKeyIds) removeKeyQuietly(keyId);
  return pending;
}

// 認可要求を検証する前にストレージから取り除き、一度だけ使用できるようにする。
// 成功したときだけ削除すると、失敗したコールバックで同じ state を再利用できるため。
export function consumeAuthorizationTransaction(
  state: string,
  now = Date.now(),
): PublicAuthorizationTransaction | null {
  const key = storageKey(state);
  const raw = sessionStorage.getItem(key);
  sessionStorage.removeItem(key);
  // 未知・使用済みの state では、ログイン済みセッションの鍵を削除しない。
  if (raw === null) return null;

  const transaction = parseTransaction(raw, key);
  if (!transaction || !isTransactionCurrent(transaction, now)) {
    removeKeyQuietly(state);
    return null;
  }
  return transaction;
}

// この機能の全レコードを消し、保存キーから導いた ID の DPoP 鍵を削除する。
// 保存データの keyId を使うと、改ざんされた値で別の鍵を削除するおそれがあるため。
export async function clearAuthorizationTransactions(): Promise<void> {
  const keyIds = new Set<string>();
  for (const key of authorizationStorageKeys()) {
    keyIds.add(key.slice(OAUTH_STORAGE_PREFIX.length));
    sessionStorage.removeItem(key);
  }
  await Promise.all([...keyIds].map((keyId) => deleteBrowserDpopKey(keyId)));
}
