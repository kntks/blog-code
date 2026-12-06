package dpop

import (
	"fmt"
	"net/url"
	"time"
)

// FailureCase is an explicit local-learning mutation, never a validation option.
type FailureCase string

const (
	WrongKey      FailureCase = "wrong-key"
	ReusedProof   FailureCase = "reused-proof"
	WrongHTM      FailureCase = "wrong-htm"
	WrongHTU      FailureCase = "wrong-htu"
	WrongATH      FailureCase = "wrong-ath"
	StaleIAT      FailureCase = "stale-iat"
	TokenAsBearer FailureCase = "bearer"
	MissingNonce  FailureCase = "missing-nonce"
	StaleNonce    FailureCase = "stale-nonce"
	NonceRetry    FailureCase = "nonce-retry"
)

type FailureSpec struct {
	Mutation   string
	Inspection string
	RFCSection string
	Statuses   []int
	Errors     []string
	NeedsNonce bool
}

func (c FailureCase) Spec() (FailureSpec, bool) {
	spec := FailureSpec{RFCSection: "RFC 9449 §7", Statuses: []int{401}, Errors: []string{"invalid_dpop_proof"}}
	switch c {
	case WrongKey:
		spec.Mutation, spec.Inspection = "Sign with a different ephemeral key", "Proof key differs from the token-bound session key"
	case ReusedProof:
		spec.RFCSection = "RFC 9449 §11.1"
		spec.Mutation, spec.Inspection = "Send the same signed Proof twice", "The second request reuses the first Proof and jti"
		spec.Statuses, spec.Errors = []int{200, 401}, []string{"", "invalid_dpop_proof"}
	case WrongHTM:
		spec.Mutation, spec.Inspection = "Sign POST but send GET", "htm does not match the HTTP method"
	case WrongHTU:
		spec.Mutation, spec.Inspection = "Sign a different target URI", "htu does not match the request URI"
	case WrongATH:
		spec.Mutation, spec.Inspection = "Hash a different token in ath", "ath does not match the transmitted access token"
	case StaleIAT:
		spec.Mutation, spec.Inspection = "Backdate iat by six minutes", "iat is older than the five-minute acceptance window"
		spec.RFCSection = "RFC 9449 §4.3"
	case TokenAsBearer:
		spec.Mutation, spec.Inspection = "Send the bound token as Bearer", "Authorization uses Bearer rather than DPoP"
		spec.Errors = []string{"invalid_token"}
	case MissingNonce, StaleNonce, NonceRetry:
		spec.NeedsNonce, spec.RFCSection = true, "RFC 9449 §9"
		spec.Mutation, spec.Inspection = "Omit the Resource Server nonce", "The initial Proof has no Resource Server nonce"
		spec.Errors = []string{"use_dpop_nonce"}
		if c == NonceRetry {
			spec.Mutation, spec.Inspection = "Retry a challenge with a newly signed Proof", "Retry has a new jti and the challenged nonce"
			spec.Statuses, spec.Errors = []int{401, 200}, []string{"use_dpop_nonce", ""}
		}
		if c == StaleNonce {
			spec.Mutation, spec.Inspection = "Use an old nonce after a successful rotation", "Final Proof uses the previous nonce with a fresh jti"
			spec.Statuses, spec.Errors = []int{401, 200, 401}, []string{"use_dpop_nonce", "", "use_dpop_nonce"}
		}
	default:
		return FailureSpec{}, false
	}
	return spec, true
}

// CreateFailureProof only constructs outbound lab requests. Normal signing and
// validation APIs have no mutation flag. Reuse/nonce sequences belong to callers.
func CreateFailureProof(c FailureCase, key *KeyPair, endpoint, accessToken, nonce string, now time.Time) (string, error) {
	if _, ok := c.Spec(); !ok {
		return "", fmt.Errorf("unknown failure case")
	}
	request := ProofRequest{Method: "GET", TargetURI: endpoint, AccessToken: accessToken, Nonce: nonce, IssuedAt: now}
	switch c {
	case WrongKey:
		var err error
		key, err = GenerateKeyPair()
		if err != nil {
			return "", err
		}
	case WrongHTM:
		request.Method = "POST"
	case WrongHTU:
		parsed, err := url.Parse(endpoint)
		if err != nil {
			return "", err
		}
		parsed.Path, parsed.RawPath = "/wrong-resource", ""
		request.TargetURI = parsed.String()
	case WrongATH:
		request.AccessToken = "lab-different-token"
	case StaleIAT:
		request.IssuedAt = now.Add(-6 * time.Minute)
	case ReusedProof, TokenAsBearer, MissingNonce, StaleNonce, NonceRetry:
		// Proof reuse, Authorization and nonce sequences are controlled by the lab runner.
	}
	return key.CreateProof(request)
}
