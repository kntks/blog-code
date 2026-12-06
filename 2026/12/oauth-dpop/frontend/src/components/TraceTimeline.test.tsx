import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it } from "vitest";
import { appendTraceEvent, clearTraceEvents } from "../features/trace/trace";
import { TraceTimeline } from "./TraceTimeline";

beforeEach(clearTraceEvents);
it("renders only the selected scenario with sanitized claims, binding and RFC links", () => {
  appendTraceEvent({
    actor: "browser",
    scenario: "public",
    protocolStep: "resource_request",
    request: { Authorization: "DPoP raw-access-secret" },
    response: { status: 200 },
    jwt: {
      header: { alg: "ES256" },
      payload: { cnf: { jkt: "same-key" }, privateKey: "private-material" },
    },
    jwkThumbprint: "same-key",
    cnfJkt: "same-key",
    ath: "token-hash",
    validationResult: { status: "success" },
    rfcSection: "RFC 9449 §7",
  });
  appendTraceEvent({
    actor: "client-server",
    scenario: "confidential",
    protocolStep: "hidden-step",
    validationResult: { status: "success" },
    rfcSection: "RFC 9449 §5",
  });
  const html = renderToStaticMarkup(<TraceTimeline scenario="public" />);
  expect(html).toContain("鍵の紐づけが一致しています");
  expect(html).toContain("rfc9449.html#section-7");
  expect(html).toContain("token-hash");
  expect(html).toContain("[REDACTED]");
  expect(html).not.toMatch(/raw-access-secret|private-material|hidden-step/);
});
it("renders an empty timeline without claiming a binding result", () => {
  expect(renderToStaticMarkup(<TraceTimeline scenario="confidential-par" />)).toContain(
    "プロトコルの履歴はまだありません。",
  );
});
