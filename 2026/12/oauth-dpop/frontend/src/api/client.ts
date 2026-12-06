import { dpopFetch } from "./dpop-fetch";

import { apiBaseUrl } from "../auth/config";

export async function apiGet<T>(path: string): Promise<T> {
  const response = await dpopFetch(`${apiBaseUrl}${path}`);

  if (!response.ok) {
    throw new Error(`API error: ${response.status}`);
  }

  return response.json();
}

export async function apiPost<TRequest, TResponse>(
  path: string,
  body: TRequest,
): Promise<TResponse> {
  const response = await dpopFetch(`${apiBaseUrl}${path}`, {
    method: "POST",

    headers: {
      "Content-Type": "application/json",
    },

    body: JSON.stringify(body),
  });

  if (!response.ok) {
    throw new Error(`API error: ${response.status}`);
  }

  return response.json();
}
