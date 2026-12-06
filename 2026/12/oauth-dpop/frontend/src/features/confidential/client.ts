import { replaceScenarioTraceEvents, type TraceEvent } from "../trace/trace";
import { getResourceNonceEnabled } from "../trace/nonce-mode";

import type { ResourceFailureCase, FailureResult } from "../lab/cases";

const bffBaseUrl = import.meta.env.VITE_CONFIDENTIAL_BFF_URL ?? "http://localhost:8081";

export type ConfidentialSession = {
  csrfToken: string;
  authenticated: boolean;
  accessTokenExpiresAt?: string;
  traces: TraceEvent[];
};

export type ConfidentialResource = {
  sub?: string;
  audience?: string;
  resource?: string;
};

type AuthorizationResponse = {
  authorizationUrl: string;
};

export class BffRequestError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "BffRequestError";
    this.status = status;
  }
}

let csrfToken: string | null = null;
let sessionRequest: Promise<ConfidentialSession> | null = null;

export function loadConfidentialSession(): Promise<ConfidentialSession> {
  // React StrictMode and route remounts can bootstrap at the same time. Share
  // one request so the CSRF token always belongs to the browser's session cookie.
  if (sessionRequest) return sessionRequest;
  csrfToken = null;
  sessionRequest = fetch(`${bffBaseUrl}/api/confidential/session`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  })
    .then((response) => readResponse<ConfidentialSession>(response))
    .then((value) => {
      csrfToken = value.csrfToken;
      return value;
    })
    .finally(() => {
      sessionRequest = null;
    });
  return sessionRequest;
}

export async function beginConfidentialLogin(): Promise<AuthorizationResponse> {
  return post<AuthorizationResponse>("login");
}

export async function refreshConfidentialSession(): Promise<ConfidentialSession> {
  const value = await post<ConfidentialSession>("refresh");
  csrfToken = value.csrfToken;
  return value;
}

export async function requestConfidentialResource(): Promise<ConfidentialResource> {
  const value = await post<ConfidentialResource>(
    "resource",
    getResourceNonceEnabled() ? {} : { nonceEnabled: false },
  );
  return { sub: value.sub, audience: value.audience, resource: value.resource };
}

export async function runConfidentialFailureLab(id: ResourceFailureCase): Promise<FailureResult> {
  return post<FailureResult>("resource", { failureCase: id });
}

export async function logoutConfidentialSession(): Promise<void> {
  await post<{ authenticated: false }>("logout");
  csrfToken = null;
}

async function post<T>(endpoint: string, body: unknown = {}): Promise<T> {
  if (!csrfToken) {
    throw new Error("The BFF session is not initialized. Reload the page and try again.");
  }
  const response = await fetch(`${bffBaseUrl}/api/confidential/${endpoint}`, {
    method: "POST",
    credentials: "include",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": csrfToken,
    },
    body: JSON.stringify(body),
  });
  return readResponse<T>(response);
}

async function readResponse<T>(response: Response): Promise<T> {
  const value = (await response.json().catch(() => null)) as {
    error?: string;
    traces?: TraceEvent[];
  } | null;
  if (!response.ok || value === null) {
    const message = value?.error?.replaceAll("_", " ") ?? `BFF request failed (${response.status})`;
    if (response.status === 401 || response.status === 403) csrfToken = null;
    throw new BffRequestError(message, response.status);
  }
  if (Array.isArray(value.traces))
    value.traces = replaceScenarioTraceEvents("confidential", value.traces);
  return value as T;
}
