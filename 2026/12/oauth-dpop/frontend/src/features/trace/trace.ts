import * as jose from "jose";

export const TRACE_TTL_MS = 30 * 60 * 1000;
export const TRACE_REDACTED = "[REDACTED]";
const MAX_TRACE_EVENTS = 200;

export type TraceScenario = "public" | "confidential" | "confidential-par";

export type TraceValidationResult = {
  status: "success" | "rejected" | "not_applicable";
  reason?: string;
};

export type TraceJWT = {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
};

/** Keep this JSON shape aligned with backend/internal/trace.Event. */
export type TraceEvent = {
  actor: string;
  scenario: TraceScenario;
  protocolStep: string;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
  jwt: TraceJWT;
  jwkThumbprint: string;
  ath: string;
  cnfJkt: string;
  validationResult: TraceValidationResult;
  rfcSection: string;
  timestamp: string;
};

export type TraceEventInput = Pick<
  TraceEvent,
  "actor" | "scenario" | "protocolStep" | "validationResult" | "rfcSection"
> &
  Partial<Pick<TraceEvent, "request" | "response" | "jwt" | "jwkThumbprint" | "ath" | "cnfJkt">>;

let events: TraceEvent[] = [];
const listeners = new Set<() => void>();

export function createTraceEvent(input: TraceEventInput, now = Date.now()): TraceEvent {
  const text = (value = "") => sanitizeTraceValue(value) as string;
  return {
    actor: text(input.actor),
    scenario: input.scenario,
    protocolStep: text(input.protocolStep),
    request: sanitizeTraceRecord(input.request ?? {}),
    response: sanitizeTraceRecord(input.response ?? {}),
    jwt: {
      header: sanitizeTraceRecord(input.jwt?.header ?? {}),
      payload: sanitizeTraceRecord(input.jwt?.payload ?? {}),
    },
    jwkThumbprint: text(input.jwkThumbprint),
    ath: text(input.ath),
    cnfJkt: text(input.cnfJkt),
    validationResult: {
      status: ["success", "rejected", "not_applicable"].includes(input.validationResult.status)
        ? input.validationResult.status
        : "not_applicable",
      ...(input.validationResult.reason
        ? { reason: sanitizeTraceValue(input.validationResult.reason) as string }
        : {}),
    },
    rfcSection: text(input.rfcSection),
    timestamp: new Date(now).toISOString(),
  };
}

export function appendTraceEvent(input: TraceEventInput, now = Date.now()): TraceEvent {
  events = prune(events, now);
  const event = createTraceEvent(input, now);
  events = [...events, event].slice(-MAX_TRACE_EVENTS);
  publish();
  return cloneEvent(event);
}

export function getTraceEvents(now = Date.now()): TraceEvent[] {
  const next = prune(events, now);
  if (next.length !== events.length) {
    events = next;
    publish();
  }
  return events.map(cloneEvent);
}

export function replaceTraceEvents(values: TraceEvent[], now = Date.now()): void {
  events = prune(values, now).slice(-MAX_TRACE_EVENTS);
  publish();
}

export function replaceScenarioTraceEvents(
  scenario: TraceScenario,
  values: TraceEvent[],
  now = Date.now(),
): TraceEvent[] {
  // Empty bootstrap responses must not erase the just-recorded logout event.
  if (values.length === 0) return [];
  const sanitized = prune(
    values.filter((event) => event.scenario === scenario),
    now,
  ).slice(-MAX_TRACE_EVENTS);
  replaceTraceEvents(
    [...getTraceEvents(now).filter((event) => event.scenario !== scenario), ...sanitized],
    now,
  );
  return sanitized.map(cloneEvent);
}

export function clearTraceEvents(): void {
  events = [];
  publish();
}

export function subscribeTraceEvents(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function sanitizeTraceRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      isSensitiveKey(key)
        ? TRACE_REDACTED
        : typeof item === "string" && isUrlKey(key)
          ? sanitizeUrl(item)
          : sanitizeTraceValue(item),
    ]),
  );
}

function sanitizeTraceValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeTraceValue);
  if (value !== null && typeof value === "object") {
    return sanitizeTraceRecord(value as Record<string, unknown>);
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (
      normalized.startsWith("basic ") ||
      normalized.startsWith("bearer ") ||
      normalized.startsWith("dpop ") ||
      normalized.includes("-----begin private key-----") ||
      normalized.includes("-----begin ec private key-----") ||
      looksLikeJWT(value)
    ) {
      return TRACE_REDACTED;
    }
  }
  return value;
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(/[_\-. ]/g, "");
  return new Set([
    "authorization",
    "authorizationurl",
    "proxyauthorization",
    "dpop",
    "cookie",
    "setcookie",
    "clientsecret",
    "password",
    "privatekey",
    "csrf",
    "csrftoken",
    "accesstoken",
    "refreshtoken",
    "idtoken",
    "token",
    "code",
    "codeverifier",
    "state",
    "nonce",
    "requesturi",
    "d",
    "p",
    "q",
    "dp",
    "dq",
    "qi",
    "oth",
    "k",
  ]).has(normalized);
}

function isUrlKey(key: string): boolean {
  const normalized = key.toLowerCase().replaceAll(/[_\-. ]/g, "");
  return ["url", "endpoint", "htu", "redirecturi"].includes(normalized);
}

function sanitizeUrl(value: string): string {
  try {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol)) return TRACE_REDACTED;
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return TRACE_REDACTED;
  }
}

function looksLikeJWT(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length === 3 && parts.every((part) => part.length > 0 && /^[A-Za-z0-9_-]+$/.test(part))
  );
}

export function decodeJWTForTrace(token: string): TraceJWT {
  try {
    return {
      header: sanitizeTraceRecord(jose.decodeProtectedHeader(token) as Record<string, unknown>),
      payload: sanitizeTraceRecord(jose.decodeJwt(token) as Record<string, unknown>),
    };
  } catch {
    return { header: {}, payload: {} };
  }
}

export function confirmationThumbprint(jwt: TraceJWT): string {
  const confirmation = jwt.payload.cnf;
  if (!confirmation || typeof confirmation !== "object" || Array.isArray(confirmation)) return "";
  const thumbprint = (confirmation as Record<string, unknown>).jkt;
  return typeof thumbprint === "string" ? thumbprint : "";
}

function prune(values: TraceEvent[], now: number): TraceEvent[] {
  return values
    .filter((event) => {
      const timestamp = Date.parse(event.timestamp);
      return Number.isFinite(timestamp) && timestamp + TRACE_TTL_MS > now;
    })
    .map(cloneEvent);
}

function cloneEvent(event: TraceEvent): TraceEvent {
  return createTraceEvent({ ...event }, Date.parse(event.timestamp));
}

function publish(): void {
  for (const listener of listeners) listener();
}
