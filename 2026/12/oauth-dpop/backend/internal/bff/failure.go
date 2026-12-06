package bff

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"

	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/trace"
)

type failureResponse struct {
	Status      int    `json:"status"`
	Error       string `json:"error"`
	NonceIssued bool   `json:"nonceIssued"`
}
type failureResult struct {
	Case      dpop.FailureCase  `json:"case"`
	Matched   bool              `json:"matched"`
	Responses []failureResponse `json:"responses"`
	Traces    []trace.Event     `json:"traces"`
}

// runFailureLab is deliberately separate from normal resource access. It never
// accepts caller-provided URLs, claims, keys, tokens or protocol error strings.
func (h *Handler) runFailureLab(ctx context.Context, value *session.Session, c dpop.FailureCase, endpoint string) (*failureResult, error) {
	spec, ok := c.Spec()
	if !ok {
		return nil, errors.New("unknown failure case")
	}
	proof, err := dpop.CreateFailureProof(c, value.DPoPKey, endpoint, value.AccessToken, "", h.now())
	if err != nil {
		return nil, err
	}
	result := &failureResult{Case: c, Responses: []failureResponse{}}
	var challengedNonce string
	for step := range spec.Statuses {
		if _, err := h.sessions.Get(value.ID); err != nil {
			return nil, err
		}
		if step > 0 && c != dpop.ReusedProof {
			// Step two uses the challenge; step three deliberately uses that now-stale
			// nonce, but always creates a fresh Proof rather than confusing it with replay.
			proof, err = dpop.CreateFailureProof(c, value.DPoPKey, endpoint, value.AccessToken, challengedNonce, h.now())
			if err != nil {
				return nil, err
			}
		}
		scheme := "DPoP"
		if c == dpop.TokenAsBearer {
			scheme = "Bearer"
		}
		observed, nextNonce, err := h.sendFailureRequest(ctx, endpoint, value.AccessToken, scheme, proof)
		if err != nil {
			return nil, err
		}
		if _, err := h.sessions.Get(value.ID); err != nil {
			return nil, err
		}
		result.Responses = append(result.Responses, observed)
		inspection := spec.Inspection
		if c == dpop.ReusedProof && step == 0 {
			inspection = "First request uses a fresh Proof"
		}
		if spec.NeedsNonce && step == 0 {
			inspection = "Initial Proof has no Resource Server nonce"
		}
		if spec.NeedsNonce && step == 1 {
			inspection = "Retry uses a newly signed Proof and the challenged nonce"
		}
		if validated, validationErr := dpop.ValidateProof(proof, dpop.ValidationContext{Method: http.MethodGet, TargetURI: endpoint, AccessToken: value.AccessToken, Now: h.now()}); validationErr != nil {
			var detail *dpop.ValidationError
			if errors.As(validationErr, &detail) {
				inspection = detail.Reason
			}
		} else if validated.Thumbprint != value.DPoPKey.Thumbprint() {
			inspection = "Proof key differs from the token-bound session key"
		}
		status := "success"
		if observed.Status >= 400 {
			status = "rejected"
		}
		accessJWT := trace.DecodeJWT(value.AccessToken)
		proofJWT := trace.DecodeJWT(proof)
		ath, _ := proofJWT.Payload["ath"].(string)
		h.recordTrace(value.ID, trace.Event{
			Actor: "client-server", ProtocolStep: "failure_lab",
			Request:  map[string]any{"method": http.MethodGet, "endpoint": endpoint, "failureCase": string(c), "mutation": spec.Mutation, "step": step + 1, "expectedAth": dpop.AccessTokenHash(value.AccessToken), "inspectionSource": "local lab inspection, not remote server diagnostics"},
			Response: map[string]any{"status": observed.Status, "error": observed.Error, "expectedStatus": spec.Statuses[step], "expectedError": spec.Errors[step], "nonceIssued": observed.NonceIssued},
			JWT:      proofJWT, JWKThumbprint: trace.ProofThumbprint(proofJWT), ATH: ath, ConfirmationJKT: trace.ConfirmationThumbprint(accessJWT),
			ValidationResult: trace.ValidationResult{Status: status, Reason: inspection}, RFCSection: spec.RFCSection,
		})
		if observed.Status != spec.Statuses[step] || observed.Error != spec.Errors[step] || (observed.Error == "use_dpop_nonce" && !observed.NonceIssued) {
			break
		}
		if step == 0 && spec.NeedsNonce && len(spec.Statuses) > 1 {
			if nextNonce == "" {
				break
			}
			challengedNonce = nextNonce
		}
		if c == dpop.StaleNonce && step == 1 && (nextNonce == "" || nextNonce == challengedNonce) {
			break
		}
	}
	result.Matched = len(result.Responses) == len(spec.Statuses)
	for i, observed := range result.Responses {
		if observed.Status != spec.Statuses[i] || observed.Error != spec.Errors[i] || (observed.Error == "use_dpop_nonce" && !observed.NonceIssued) {
			result.Matched = false
		}
	}
	// A concurrent logout must not return a successful run against a dead session.
	current, err := h.sessions.Get(value.ID)
	if err != nil {
		return nil, err
	}
	result.Traces = trace.CloneEvents(current.Traces)
	return result, nil
}

func (h *Handler) sendFailureRequest(ctx context.Context, endpoint, token, scheme, proof string) (failureResponse, string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return failureResponse{}, "", err
	}
	request.Header.Set("Authorization", scheme+" "+token)
	request.Header.Set("DPoP", proof)
	response, err := h.httpClient.Do(request)
	if err != nil {
		return failureResponse{}, "", err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, maxResourceBody))
		_ = response.Body.Close()
	}()
	observed := failureResponse{Status: response.StatusCode}
	// Never copy upstream response bodies or arbitrary authentication diagnostics.
	challenge := response.Header.Get("WWW-Authenticate")
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(challenge)), "dpop ") {
		for _, code := range []string{"invalid_token", "invalid_dpop_proof", "use_dpop_nonce"} {
			if strings.Contains(challenge, `error="`+code+`"`) {
				observed.Error = code
				break
			}
		}
	}
	var nonce string
	if values := response.Header.Values("DPoP-Nonce"); len(values) == 1 && len(values[0]) <= 4096 {
		nonce = values[0]
	}
	observed.NonceIssued = nonce != ""
	return observed, nonce, nil
}
