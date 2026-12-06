import {
  calculateBrowserDpopJkt,
  createBrowserDpopKeyPair,
  type BrowserDpopKeyPair,
} from "../../dpop/browser-key";
import {
  calculateAccessTokenHash,
  createBrowserDpopProof,
  type CreateDpopProofOptions,
} from "../../dpop/proof";
import { learningResourceURL } from "../trace/nonce-mode";
import { appendTraceEvent, confirmationThumbprint, decodeJWTForTrace } from "../trace/trace";
import {
  failureResult,
  failureSpec,
  type FailureResponse,
  type FailureResult,
  type ResourceFailureCase,
} from "./cases";

// Outbound learning mutations only. The normal Proof factory and fetch helper
// are not given a failure flag and retain their existing security rules.
export async function runPublicLab(
  id: ResourceFailureCase,
  endpoint: string,
  accessToken: string,
  keyPair: BrowserDpopKeyPair,
  checkSession: () => void,
  fetcher: typeof fetch = fetch,
): Promise<FailureResult> {
  const spec = failureSpec(id);
  const target = spec.nonce ? endpoint : learningResourceURL(endpoint);
  const options: CreateDpopProofOptions = { keyPair, url: target, method: "GET", accessToken };
  switch (id) {
    case "wrong-key":
      options.keyPair = await createBrowserDpopKeyPair();
      break;
    case "wrong-htm":
      options.method = "POST";
      break;
    case "wrong-htu":
      options.url = new URL("/wrong-resource", target).toString();
      break;
    case "wrong-ath":
      options.accessToken = "lab-different-token";
      break;
    case "stale-iat":
      options.now = Date.now() - 6 * 60 * 1000;
      break;
  }
  checkSession();
  let proof = await createBrowserDpopProof(options);
  let challengedNonce = "";
  const responses: FailureResponse[] = [];
  for (let step = 0; step < spec.statuses.length; step++) {
    if (step > 0 && id !== "reused-proof") {
      proof = await createBrowserDpopProof({ ...options, nonce: challengedNonce });
    }
    checkSession();
    const response = await fetcher(target, {
      method: "GET",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      headers: {
        Authorization: `${id === "bearer" ? "Bearer" : "DPoP"} ${accessToken}`,
        DPoP: proof,
      },
    });
    checkSession();
    const header = response.headers.get("WWW-Authenticate") ?? "";
    const error = /^DPoP\s/i.test(header)
      ? (["invalid_token", "invalid_dpop_proof", "use_dpop_nonce"].find((code) =>
          header.includes(`error="${code}"`),
        ) ?? "")
      : "";
    const rawNonce = response.headers.get("DPoP-Nonce") ?? "";
    const nextNonce = rawNonce.length <= 4096 ? rawNonce : "";
    const observed = { status: response.status, error, nonceIssued: nextNonce !== "" };
    responses.push(observed);
    await response.body?.cancel();
    checkSession();
    const jwt = decodeJWTForTrace(proof);
    const jwkThumbprint = await calculateBrowserDpopJkt(options.keyPair.publicKey);
    const expectedAth = await calculateAccessTokenHash(accessToken);
    checkSession();
    let inspection: string = spec.inspection;
    if (id === "reused-proof" && step === 0) inspection = "First request uses a fresh Proof";
    if (spec.nonce && step === 0) inspection = "Initial Proof has no Resource Server nonce";
    if (spec.nonce && step === 1)
      inspection = "Retry uses a newly signed Proof and the challenged nonce";
    appendTraceEvent({
      actor: "browser",
      scenario: "public",
      protocolStep: "failure_lab",
      request: {
        method: "GET",
        endpoint: target,
        failureCase: id,
        mutation: spec.mutation,
        step: step + 1,
        expectedAth,
        inspectionSource: "local lab inspection, not remote server diagnostics",
      },
      response: {
        ...observed,
        expectedStatus: spec.statuses[step],
        expectedError: spec.errors[step],
      },
      jwt,
      jwkThumbprint,
      ath: typeof jwt.payload.ath === "string" ? jwt.payload.ath : "",
      cnfJkt: confirmationThumbprint(decodeJWTForTrace(accessToken)),
      validationResult: { status: response.ok ? "success" : "rejected", reason: inspection },
      rfcSection: `RFC 9449 §${spec.rfc}`,
    });
    if (
      observed.status !== spec.statuses[step] ||
      observed.error !== spec.errors[step] ||
      (error === "use_dpop_nonce" && !observed.nonceIssued)
    )
      break;
    if (step === 0 && spec.nonce && spec.statuses.length > 1) {
      if (!nextNonce) break;
      challengedNonce = nextNonce;
    }
    if (id === "stale-nonce" && step === 1 && (!nextNonce || nextNonce === challengedNonce)) break;
  }
  return failureResult(id, responses);
}
