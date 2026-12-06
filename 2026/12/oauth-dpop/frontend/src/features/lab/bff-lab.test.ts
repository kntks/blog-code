import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadConfidentialSession, runConfidentialFailureLab } from "../confidential/client";
import {
  loadConfidentialPARSession,
  runConfidentialPARFailureLab,
} from "../confidential-par/client";
import { clearTraceEvents, createTraceEvent, getTraceEvents } from "../trace/trace";
import { resourceCases } from "./cases";

const fakeCredential = "never-return-secret";
beforeEach(clearTraceEvents);
afterEach(() => vi.unstubAllGlobals());
it.each(["confidential", "confidential-par"] as const)(
  "%s sends only an allowlisted case and keeps trace credentials masked",
  async (scenario) => {
    const trace = createTraceEvent({
      actor: "client-server",
      scenario,
      protocolStep: "failure_lab",
      validationResult: { status: "rejected", reason: "local inspection" },
      rfcSection: "RFC 9449 §7",
    });
    trace.request = { client_secret: fakeCredential };
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        Response.json({ csrfToken: "csrf-memory", authenticated: true, traces: [] }),
      );
    vi.stubGlobal("fetch", fetcher);
    const load = scenario === "confidential" ? loadConfidentialSession : loadConfidentialPARSession;
    const run =
      scenario === "confidential" ? runConfidentialFailureLab : runConfidentialPARFailureLab;
    await load();
    for (const spec of resourceCases) {
      fetcher.mockResolvedValueOnce(
        Response.json({
          case: spec.id,
          matched: true,
          responses: spec.statuses.map((status, index) => ({
            status,
            error: spec.errors[index],
            nonceIssued: spec.nonce,
          })),
          traces: [trace],
        }),
      );
      await run(spec.id);
      expect(fetcher.mock.lastCall).toEqual([
        `http://localhost:8081/api/${scenario}/resource`,
        expect.objectContaining({
          credentials: "include",
          cache: "no-store",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": "csrf-memory" },
          body: JSON.stringify({ failureCase: spec.id }),
        }),
      ]);
    }
    expect(JSON.stringify(getTraceEvents())).not.toContain("never-return-secret");
  },
);

it("reuses combined PAR mismatch handling without issuing resource access", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ csrfToken: "csrf-memory", authenticated: false, traces: [] }),
    )
    .mockResolvedValueOnce(Response.json({ error: "par_binding_mismatch" }, { status: 400 }))
    .mockResolvedValueOnce(
      Response.json({ csrfToken: "csrf-memory", authenticated: false, traces: [] }),
    );
  vi.stubGlobal("fetch", fetcher);
  await loadConfidentialPARSession();
  expect((await runConfidentialPARFailureLab("par-mismatch")).matched).toBe(true);
  expect(fetcher.mock.calls[1]?.[1]?.body).toBe(
    JSON.stringify({ bindingMode: "both", simulateMismatch: true }),
  );
  expect(fetcher.mock.calls.map(([url]) => url)).not.toContain(
    "http://localhost:8081/api/confidential-par/resource",
  );
});

it("does not confuse another PAR error with a key mismatch", async () => {
  const fetcher = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json({ csrfToken: "csrf-memory", authenticated: false, traces: [] }),
    )
    .mockResolvedValueOnce(Response.json({ error: "invalid_par_binding" }, { status: 400 }));
  vi.stubGlobal("fetch", fetcher);
  await loadConfidentialPARSession();
  await expect(runConfidentialPARFailureLab("par-mismatch")).rejects.toThrow(
    "Select a valid PAR key-binding mode",
  );
});
