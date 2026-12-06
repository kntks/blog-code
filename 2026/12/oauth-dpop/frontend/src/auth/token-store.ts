import type { TokenResponse } from "./token";

import { refreshAccessToken } from "./token";

type Tokens = {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
};

let tokens: Tokens | null = null;

let refreshPromise: Promise<string> | null = null;

export function setTokens(response: TokenResponse): void {
  tokens = {
    accessToken: response.access_token,

    refreshToken: response.refresh_token ?? tokens?.refreshToken,

    expiresAt: Date.now() + response.expires_in * 1000,
  };
}

export function hasAccessToken(): boolean {
  return tokens !== null;
}

async function performRefresh(): Promise<string> {
  if (!tokens?.refreshToken) {
    throw new Error("Refresh token is not available");
  }

  const response = await refreshAccessToken(tokens.refreshToken);

  setTokens(response);

  return response.access_token;
}

export async function getAccessToken(): Promise<string> {
  if (!tokens) {
    throw new Error("Not authenticated");
  }

  const refreshBefore = 30_000;

  if (Date.now() < tokens.expiresAt - refreshBefore) {
    return tokens.accessToken;
  }

  refreshPromise ??= performRefresh().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise;
}
