package oauth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"oauth-dpop/internal/dpop"
)

// PARBindingMode selects how a PAR request binds the authorization code to a DPoP key.
type PARBindingMode string

const (
	PARBindingBody   PARBindingMode = "body"
	PARBindingHeader PARBindingMode = "header"
	PARBindingBoth   PARBindingMode = "both"
)

var (
	ErrInvalidPARBindingMode = errors.New("invalid PAR DPoP binding mode")
	ErrPARBindingMismatch    = errors.New("PAR DPoP key binding mismatch")
)

// PARResponse is the successful response from a Pushed Authorization Request.
type PARResponse struct {
	RequestURI string `json:"request_uri"`
	ExpiresIn  int    `json:"expires_in"`
}

// PARRequestError describes a protocol error returned by the PAR endpoint.
type PARRequestError struct {
	StatusCode  int
	OAuthError  string
	Description string
}

func (e *PARRequestError) Error() string {
	message := fmt.Sprintf("PAR endpoint returned status %d", e.StatusCode)
	if e.OAuthError != "" {
		message += ": " + e.OAuthError
	}
	if e.Description != "" {
		message += ": " + e.Description
	}
	return message
}

// PushAuthorizationRequestDPoP sends a PAR request with the selected RFC 9449
// key-binding mechanism. Body and proof keys are explicit so combined mode can
// reject a mismatched pair before sending anything to the authorization server.
func PushAuthorizationRequestDPoP(
	ctx context.Context,
	client *http.Client,
	endpoint, clientID, clientSecret, redirectURI, state, nonce, challenge string,
	mode PARBindingMode,
	bodyKey, proofKey *dpop.KeyPair,
) (*PARResponse, error) {
	form := parAuthorizationParameters(clientID, redirectURI, state, nonce, challenge)
	var proof string

	switch mode {
	case PARBindingBody:
		if bodyKey == nil || proofKey != nil {
			return nil, ErrInvalidPARBindingMode
		}
		form.Set("dpop_jkt", bodyKey.Thumbprint())
	case PARBindingHeader:
		if bodyKey != nil || proofKey == nil {
			return nil, ErrInvalidPARBindingMode
		}
	case PARBindingBoth:
		if bodyKey == nil || proofKey == nil {
			return nil, ErrInvalidPARBindingMode
		}
		if bodyKey.Thumbprint() != proofKey.Thumbprint() {
			return nil, ErrPARBindingMismatch
		}
		form.Set("dpop_jkt", bodyKey.Thumbprint())
	default:
		return nil, ErrInvalidPARBindingMode
	}

	if proofKey != nil {
		var err error
		proof, err = proofKey.CreateProof(dpop.ProofRequest{Method: http.MethodPost, TargetURI: endpoint})
		if err != nil {
			return nil, fmt.Errorf("create PAR DPoP Proof: %w", err)
		}
	}
	return sendPARRequest(ctx, client, endpoint, clientID, clientSecret, form, proof)
}

// PushAuthorizationRequest sends the authorization parameters to the PAR
// endpoint using client_secret_basic authentication.
func PushAuthorizationRequest(
	ctx context.Context,
	client *http.Client,
	endpoint string,
	clientID string,
	clientSecret string,
	redirectURI string,
	state string,
	nonce string,
	challenge string,
) (*PARResponse, error) {
	if client == nil {
		client = http.DefaultClient
	}
	form := parAuthorizationParameters(clientID, redirectURI, state, nonce, challenge)
	return sendPARRequest(ctx, client, endpoint, clientID, clientSecret, form, "")
}

func parAuthorizationParameters(clientID, redirectURI, state, nonce, challenge string) url.Values {
	return url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {redirectURI},
		"scope":                 {"openid profile email"},
		"state":                 {state},
		"nonce":                 {nonce},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}
}

func sendPARRequest(
	ctx context.Context,
	client *http.Client,
	endpoint, clientID, clientSecret string,
	form url.Values,
	proof string,
) (*PARResponse, error) {
	if client == nil {
		client = http.DefaultClient
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("create PAR request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if proof != "" {
		req.Header.Set("DPoP", proof)
	}
	// RFC 6749 requires each credential to be form-encoded before HTTP Basic
	// authentication is applied.
	req.SetBasicAuth(url.QueryEscape(clientID), url.QueryEscape(clientSecret))

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("PAR request failed: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusCreated {
		var oauthError struct {
			Error            string `json:"error"`
			ErrorDescription string `json:"error_description"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&oauthError)
		return nil, &PARRequestError{
			StatusCode:  resp.StatusCode,
			OAuthError:  oauthError.Error,
			Description: oauthError.ErrorDescription,
		}
	}

	var result PARResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, fmt.Errorf("decode PAR response: %w", err)
	}
	if result.RequestURI == "" || result.ExpiresIn <= 0 {
		return nil, fmt.Errorf("invalid PAR response: request_uri and positive expires_in are required")
	}
	return &result, nil
}
