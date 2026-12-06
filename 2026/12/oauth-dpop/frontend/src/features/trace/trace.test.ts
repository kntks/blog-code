import * as jose from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import {
  TRACE_REDACTED,
  TRACE_TTL_MS,
  appendTraceEvent,
  clearTraceEvents,
  confirmationThumbprint,
  createTraceEvent,
  decodeJWTForTrace,
  getTraceEvents,
  sanitizeTraceRecord,
  replaceScenarioTraceEvents,
} from "./trace";

// Synthetic redaction input, not a configured credential or actual PEM key.
const fakeCredential = "client-secret";
const fakePemMarker = ["-----BEGIN", "PRIVATE KEY-----\nprivate-key"].join(" ");
beforeEach(() => clearTraceEvents());

describe("shared learning trace", () => {
  it("creates the common schema used by all three scenarios", () => {
    const value = createTraceEvent(
      {
        actor: "public-client",
        scenario: "public",
        protocolStep: "token_exchange",
        request: { method: "POST" },
        response: { status: 200 },
        jwt: { header: { typ: "dpop+jwt" }, payload: { htm: "POST" } },
        jwkThumbprint: "jkt",
        ath: "ath",
        cnfJkt: "cnf",
        validationResult: { status: "success" },
        rfcSection: "RFC 9449 §5",
      },
      Date.UTC(2026, 8, 19, 12),
    );

    expect(value).toEqual({
      actor: "public-client",
      scenario: "public",
      protocolStep: "token_exchange",
      request: { method: "POST" },
      response: { status: 200 },
      jwt: { header: { typ: "dpop+jwt" }, payload: { htm: "POST" } },
      jwkThumbprint: "jkt",
      ath: "ath",
      cnfJkt: "cnf",
      validationResult: { status: "success" },
      rfcSection: "RFC 9449 §5",
      timestamp: "2026-09-19T12:00:00.000Z",
    });
  });

  it("redacts credentials, OAuth transaction material, private JWK data, and raw JWTs", async () => {
    const keyPair = await jose.generateKeyPair("ES256", { extractable: true });
    const token = await new jose.SignJWT({ sub: "user", access_token: "payload-token" })
      .setProtectedHeader({ alg: "ES256", jwk: await jose.exportJWK(keyPair.privateKey) })
      .sign(keyPair.privateKey);
    const sanitized = sanitizeTraceRecord({
      headers: { Authorization: "DPoP access-secret", DPoP: token, Cookie: "oauth_session=value" },
      body: {
        client_secret: fakeCredential,
        code_verifier: "verifier-value",
        safe: "visible",
        material: fakePemMarker,
      },
      endpoint:
        "https://issuer.example/authorize?code=authorization-code&state=state-value#fragment",
      raw: token,
    });
    const decoded = decodeJWTForTrace(token);
    const serialized = JSON.stringify({ sanitized, decoded });

    expect(serialized).not.toMatch(
      /access-secret|client-secret|verifier-value|oauth_session=value|payload-token|private-key|authorization-code|state-value|fragment/,
    );
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain((await jose.exportJWK(keyPair.privateKey)).d ?? "impossible");
    expect(sanitized).toMatchObject({
      headers: { Authorization: TRACE_REDACTED, DPoP: TRACE_REDACTED, Cookie: TRACE_REDACTED },
      body: { client_secret: TRACE_REDACTED, code_verifier: TRACE_REDACTED, safe: "visible" },
      raw: TRACE_REDACTED,
    });
  });

  it("sanitizes imported snapshots and keeps scenario traces separate", () => {
    const now = Date.now();
    const publicEvent = createTraceEvent(
      {
        actor: "browser",
        scenario: "public",
        protocolStep: "resource_request",
        validationResult: { status: "success" },
        rfcSection: "RFC 9449 §7",
      },
      now,
    );
    appendTraceEvent(publicEvent, now);
    const imported = {
      ...publicEvent,
      scenario: "confidential" as const,
      request: {
        endpoint: "https://user:url-password@example.com/api?token=secret",
        broken: "safe",
        nonce: "oidc-secret",
      },
      response: { raw: "Basic credential-value" },
      jwkThumbprint: "Bearer hidden-value",
      validationResult: { status: "rejected" as const, reason: "DPoP hidden-value" },
    };
    const sanitized = replaceScenarioTraceEvents("confidential", [imported], now);
    expect(JSON.stringify(sanitized)).not.toMatch(
      /url-password|oidc-secret|credential-value|hidden-value/,
    );
    sanitized[0]!.request.endpoint = "returned-snapshot-mutated";
    imported.request.endpoint = "mutated";
    replaceScenarioTraceEvents("confidential", [], now);
    const values = getTraceEvents(now);
    expect(values).toHaveLength(2);
    expect(values[1]?.request.endpoint).toBe("https://example.com/api");
    expect(JSON.stringify(values)).not.toMatch(
      /url-password|oidc-secret|credential-value|hidden-value|mutated/,
    );
    expect(getTraceEvents(now + TRACE_TTL_MS)).toEqual([]);
  });

  it("decodes safe binding claims and extracts cnf.jkt", async () => {
    const secret = new TextEncoder().encode("test-signing-secret-test-signing-secret");
    const token = await new jose.SignJWT({ cnf: { jkt: "bound-thumbprint" }, aud: "dpop-api" })
      .setProtectedHeader({ alg: "HS256", typ: "JWT" })
      .sign(secret);
    const decoded = decodeJWTForTrace(token);
    expect(decoded.header).toMatchObject({ alg: "HS256", typ: "JWT" });
    expect(decoded.payload).toMatchObject({ aud: "dpop-api", cnf: { jkt: "bound-thumbprint" } });
    expect(confirmationThumbprint(decoded)).toBe("bound-thumbprint");
  });

  it("expires in-memory traces after thirty minutes and isolates snapshots", () => {
    const now = Date.UTC(2026, 8, 19, 12);
    appendTraceEvent(
      {
        actor: "client-server",
        scenario: "confidential",
        protocolStep: "authorization_request",
        validationResult: { status: "success" },
        rfcSection: "RFC 9449 §10",
      },
      now,
    );
    const snapshot = getTraceEvents(now + TRACE_TTL_MS - 1);
    snapshot[0]!.request.changed = true;
    expect(getTraceEvents(now + TRACE_TTL_MS - 1)[0]?.request).not.toHaveProperty("changed");
    expect(getTraceEvents(now + TRACE_TTL_MS)).toEqual([]);
  });
});
