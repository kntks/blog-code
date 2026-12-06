package oauth

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	"oauth-dpop/internal/dpop"
)

// ExchangeCodeDPoP exchanges a PKCE-bound authorization code using
// client_secret_basic and a Proof signed by the session's DPoP key.
func ExchangeCodeDPoP(
	ctx context.Context,
	client *http.Client,
	tokenEndpoint, clientID, clientSecret, code, redirectURI, verifier string,
	key *dpop.KeyPair,
) (*TokenResponse, error) {
	return sendDPoPTokenRequest(ctx, client, tokenEndpoint, clientID, clientSecret, key, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirectURI},
		"code_verifier": {verifier},
	})
}

// RefreshTokenDPoP rotates a confidential client's tokens using the same
// DPoP key to which the refresh token is bound.
func RefreshTokenDPoP(
	ctx context.Context,
	client *http.Client,
	tokenEndpoint, clientID, clientSecret, refreshToken string,
	key *dpop.KeyPair,
) (*TokenResponse, error) {
	return sendDPoPTokenRequest(ctx, client, tokenEndpoint, clientID, clientSecret, key, url.Values{
		"grant_type":    {"refresh_token"},
		"refresh_token": {refreshToken},
	})
}

// RevokeRefreshTokenDPoP revokes a refresh token when the provider exposes a
// revocation endpoint. Local session cleanup must still happen if revocation
// fails or the endpoint is unavailable.
func RevokeRefreshTokenDPoP(
	ctx context.Context,
	client *http.Client,
	revocationEndpoint, clientID, clientSecret, refreshToken string,
	key *dpop.KeyPair,
) error {
	if refreshToken == "" {
		return nil
	}
	if client == nil {
		client = http.DefaultClient
	}
	proof, err := key.CreateProof(dpop.ProofRequest{
		Method:    http.MethodPost,
		TargetURI: revocationEndpoint,
	})
	if err != nil {
		return fmt.Errorf("create revocation DPoP Proof: %w", err)
	}
	form := url.Values{
		"token":           {refreshToken},
		"token_type_hint": {"refresh_token"},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, revocationEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return fmt.Errorf("create token revocation request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("DPoP", proof)
	setOAuthBasicAuth(req, clientID, clientSecret)
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("token revocation request failed: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("revocation endpoint returned status %d", resp.StatusCode)
	}
	return nil
}

func sendDPoPTokenRequest(
	ctx context.Context,
	client *http.Client,
	tokenEndpoint, clientID, clientSecret string,
	key *dpop.KeyPair,
	form url.Values,
) (*TokenResponse, error) {
	if client == nil {
		client = http.DefaultClient
	}
	proof, err := key.CreateProof(dpop.ProofRequest{
		Method:    http.MethodPost,
		TargetURI: tokenEndpoint,
	})
	if err != nil {
		return nil, fmt.Errorf("create token endpoint DPoP Proof: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, tokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, fmt.Errorf("create token request: %w", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("DPoP", proof)
	setOAuthBasicAuth(req, clientID, clientSecret)

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("token request failed: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
		return nil, fmt.Errorf("token endpoint returned status %d", resp.StatusCode)
	}
	var tokenResponse TokenResponse
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&tokenResponse); err != nil {
		return nil, fmt.Errorf("token response could not be decoded: %w", err)
	}
	return &tokenResponse, nil
}

// RFC 6749 §2.3.1 requires client credentials to be form-encoded before they
// are used as the HTTP Basic username and password.
func setOAuthBasicAuth(req *http.Request, clientID, clientSecret string) {
	req.SetBasicAuth(url.QueryEscape(clientID), url.QueryEscape(clientSecret))
}
