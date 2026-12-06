import { replaceScenarioTraceEvents, type TraceEvent } from "../trace/trace";
import { getResourceNonceEnabled } from "../trace/nonce-mode";
import { BffRequestError } from "../confidential/client";

import { failureResult, type FailureCase, type FailureResult } from "../lab/cases";

const bffBaseUrl = import.meta.env.VITE_CONFIDENTIAL_BFF_URL ?? "http://localhost:8081";
const apiBase = `${bffBaseUrl}/api/confidential-par`;

export type PARBindingMode = "body" | "header" | "both";

export type ConfidentialPARSession = {
  csrfToken: string;
  authenticated: boolean;
  accessTokenExpiresAt?: string;
  traces: TraceEvent[];
};

export type ConfidentialPARResource = {
  sub?: string;
  audience?: string;
  resource?: string;
};

type AuthorizationResponse = {
  authorizationUrl: string;
  parBindingMode: PARBindingMode;
  requestUriExpiresIn: number;
};

let csrfToken: string | null = null;
let sessionRequest: Promise<ConfidentialPARSession> | null = null;

export function loadConfidentialPARSession(): Promise<ConfidentialPARSession> {
  // Share StrictMode/remount bootstraps so the CSRF token matches the cookie.
  if (sessionRequest) return sessionRequest;
  csrfToken = null;
  sessionRequest = fetch(`${apiBase}/session`, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  })
    .then((response) => readResponse<ConfidentialPARSession>(response))
    .then((value) => {
      csrfToken = value.csrfToken;
      return value;
    })
    .finally(() => {
      sessionRequest = null;
    });
  return sessionRequest;
}

export async function beginConfidentialPARLogin(
  bindingMode: PARBindingMode,
  simulateMismatch: boolean,
): Promise<AuthorizationResponse> {
  return post<AuthorizationResponse>("login", { bindingMode, simulateMismatch });
}

export async function refreshConfidentialPARSession(): Promise<ConfidentialPARSession> {
  const value = await post<ConfidentialPARSession>("refresh", {});
  csrfToken = value.csrfToken;
  return value;
}

export async function requestConfidentialPARResource(): Promise<ConfidentialPARResource> {
  const value = await post<ConfidentialPARResource>(
    "resource",
    getResourceNonceEnabled() ? {} : { nonceEnabled: false },
  );
  return { sub: value.sub, audience: value.audience, resource: value.resource };
}

export async function runConfidentialPARFailureLab(id: FailureCase): Promise<FailureResult> {
  if (id !== "par-mismatch") return post<FailureResult>("resource", { failureCase: id });
  try {
    await beginConfidentialPARLogin("both", true);
    await loadConfidentialPARSession();
    return failureResult(id, [{ status: 200, error: "", nonceIssued: false }]);
  } catch (cause) {
    if (
      !(cause instanceof BffRequestError) ||
      cause.status !== 400 ||
      cause.message !==
        "PAR key binding mismatch: the body thumbprint and DPoP proof identify different keys."
    )
      throw cause;
    await loadConfidentialPARSession();
    return failureResult(id, [
      { status: cause.status, error: "par_binding_mismatch", nonceIssued: false },
    ]);
  }
}

export async function logoutConfidentialPARSession(): Promise<void> {
  await post<{ authenticated: false }>("logout", {});
  csrfToken = null;
}

async function post<T>(endpoint: string, body: unknown): Promise<T> {
  if (!csrfToken) {
    throw new Error("The BFF session is not initialized. Reload the page and try again.");
  }
  const response = await fetch(`${apiBase}/${endpoint}`, {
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
    const messages: Record<string, string> = {
      par_binding_mismatch:
        "PAR key binding mismatch: the body thumbprint and DPoP proof identify different keys.",
      invalid_par_binding: "Select a valid PAR key-binding mode.",
      par_request_failed: "The authorization server rejected the pushed authorization request.",
    };
    const message = value?.error
      ? (messages[value.error] ?? value.error.replaceAll("_", " "))
      : `BFF request failed (${response.status})`;
    if (response.status === 401 || response.status === 403) csrfToken = null;
    throw new BffRequestError(message, response.status);
  }
  if (Array.isArray(value.traces))
    value.traces = replaceScenarioTraceEvents("confidential-par", value.traces);
  return value as T;
}
