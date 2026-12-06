import { exchangeAuthorizationCode } from "./token";
import { setTokens } from "./token-store";

type AuthorizationState = {
  codeVerifier: string;
};

export async function handleAuthCallback(): Promise<boolean> {
  const url = new URL(window.location.href);

  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");

  if (!code || !state) {
    return false;
  }

  const key = `oauth:${state}`;
  const raw = sessionStorage.getItem(key);

  if (!raw) {
    throw new Error("Invalid OAuth state");
  }

  const { codeVerifier } = JSON.parse(raw) as AuthorizationState;

  // token request は非同期処理のため、完了後にURLを書き換えると、
  // React StrictMode などで同じ callback が再実行される可能性がある。
  // code/state を先にURLから消して、同じ認可コードの二重処理を防ぐ。
  window.history.replaceState({}, document.title, window.location.pathname);

  // state は一度だけ利用できるよう、token request の前に削除する。
  sessionStorage.removeItem(key);

  const tokens = await exchangeAuthorizationCode(code, codeVerifier);

  setTokens(tokens);

  return true;
}
