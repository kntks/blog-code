package oauth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"

	"oauth-dpop/internal/dpop"
)

func TestExchangeCodeDPoPUsesBasicAuthPKCEAndDPoPProof(t *testing.T) {
	key, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	var server *httptest.Server
	server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/token" {
			t.Errorf("request = %s %s", r.Method, r.URL.Path)
		}
		username, password, ok := r.BasicAuth()
		if !ok || username != "client%2Bid" || password != "secret%26value" {
			t.Errorf("Basic credentials = %q/%q, ok = %t", username, password, ok)
		}
		if err := r.ParseForm(); err != nil {
			t.Errorf("ParseForm() error = %v", err)
		}
		for name, want := range map[string]string{
			"grant_type":    "authorization_code",
			"code":          "code-value",
			"redirect_uri":  "http://localhost:8081/callback",
			"code_verifier": "pkce-verifier",
		} {
			if got := r.Form.Get(name); got != want {
				t.Errorf("form[%q] = %q, want %q", name, got, want)
			}
		}
		if r.Form.Has("client_id") || r.Form.Has("client_secret") {
			t.Error("client credentials were sent in the request body")
		}
		proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{
			Method: http.MethodPost, TargetURI: server.URL + "/token",
		})
		if err != nil || proof.Thumbprint != key.Thumbprint() {
			t.Errorf("token endpoint Proof = %v, err = %v", proof, err)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenResponse{
			AccessToken: "access-token", RefreshToken: "refresh-token", IDToken: "id-token", TokenType: "DPoP", ExpiresIn: 60,
		})
	}))
	defer server.Close()

	response, err := ExchangeCodeDPoP(
		context.Background(), server.Client(), server.URL+"/token", "client+id", "secret&value",
		"code-value", "http://localhost:8081/callback", "pkce-verifier", key,
	)
	if err != nil {
		t.Fatalf("ExchangeCodeDPoP() error = %v", err)
	}
	if response.AccessToken != "access-token" || response.RefreshToken != "refresh-token" || response.IDToken != "id-token" || response.ExpiresIn != 60 {
		t.Fatalf("unexpected token response: %+v", response)
	}
}

func TestRefreshTokenDPoPAndRevokeUseTheSessionKey(t *testing.T) {
	key, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	var refreshProofThumbprint string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username, password, ok := r.BasicAuth()
		if !ok || username != "client" || password != "secret" {
			t.Errorf("unexpected Basic credentials")
		}
		proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{
			Method: http.MethodPost, TargetURI: "http://" + r.Host + r.URL.RequestURI(),
		})
		if err != nil || proof.Thumbprint != key.Thumbprint() {
			t.Errorf("Proof = %v, err = %v", proof, err)
		} else {
			refreshProofThumbprint = proof.Thumbprint
		}
		if err := r.ParseForm(); err != nil {
			t.Errorf("ParseForm() error = %v", err)
		}
		switch r.URL.Path {
		case "/token":
			if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "old-refresh-token" {
				t.Errorf("unexpected refresh form: %v", r.Form)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(TokenResponse{
				AccessToken: "new-access-token", RefreshToken: "new-refresh-token", TokenType: "DPoP", ExpiresIn: 60,
			})
		case "/revoke":
			if r.Form.Get("token") != "new-refresh-token" || r.Form.Get("token_type_hint") != "refresh_token" {
				t.Errorf("unexpected revocation form: %v", r.Form)
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
		}
	}))
	defer server.Close()

	refreshed, err := RefreshTokenDPoP(context.Background(), server.Client(), server.URL+"/token", "client", "secret", "old-refresh-token", key)
	if err != nil {
		t.Fatalf("RefreshTokenDPoP() error = %v", err)
	}
	if refreshed.AccessToken != "new-access-token" || refreshed.RefreshToken != "new-refresh-token" {
		t.Fatalf("unexpected refresh response: %+v", refreshed)
	}
	if err := RevokeRefreshTokenDPoP(context.Background(), server.Client(), server.URL+"/revoke", "client", "secret", "new-refresh-token", key); err != nil {
		t.Fatalf("RevokeRefreshTokenDPoP() error = %v", err)
	}
	if refreshProofThumbprint != key.Thumbprint() {
		t.Fatalf("proof thumbprint = %q, want %q", refreshProofThumbprint, key.Thumbprint())
	}
}

func TestBuildDPoPAuthorizationURL(t *testing.T) {
	value, err := BuildDPoPAuthorizationURL(
		"https://issuer.example/authorize?prompt=login", "client", "http://localhost:8081/callback",
		"state", "nonce", "challenge", "jkt-value",
	)
	if err != nil {
		t.Fatalf("BuildDPoPAuthorizationURL() error = %v", err)
	}
	parsed, err := url.Parse(value)
	if err != nil {
		t.Fatal(err)
	}
	for key, want := range map[string]string{
		"prompt":                "login",
		"client_id":             "client",
		"state":                 "state",
		"nonce":                 "nonce",
		"code_challenge":        "challenge",
		"code_challenge_method": "S256",
		"dpop_jkt":              "jkt-value",
	} {
		if got := parsed.Query().Get(key); got != want {
			t.Errorf("query[%q] = %q, want %q", key, got, want)
		}
	}
}
