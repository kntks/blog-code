package oauth

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestPKCEChallengeS256(t *testing.T) {
	const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"
	const want = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	if got := PKCEChallengeS256(verifier); got != want {
		t.Fatalf("PKCEChallengeS256() = %q, want %q", got, want)
	}
}

func TestRandomString(t *testing.T) {
	value, err := RandomString(32)
	if err != nil {
		t.Fatalf("RandomString() error = %v", err)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		t.Fatalf("RandomString() returned invalid base64url: %v", err)
	}
	if len(decoded) != 32 {
		t.Fatalf("decoded length = %d, want 32", len(decoded))
	}
}

func TestFetchDiscovery(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/realms/myrealm/.well-known/openid-configuration" {
			t.Errorf("request path = %q", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"issuer":"http://issuer/realms/myrealm","authorization_endpoint":"http://issuer/auth","token_endpoint":"http://issuer/token","jwks_uri":"http://issuer/keys"}`)
	}))
	defer server.Close()

	discovery, err := FetchDiscovery(context.Background(), server.Client(), server.URL+"/realms/myrealm/")
	if err != nil {
		t.Fatalf("FetchDiscovery() error = %v", err)
	}
	if discovery.AuthorizationEndpoint != "http://issuer/auth" || discovery.TokenEndpoint != "http://issuer/token" {
		t.Fatalf("unexpected discovery metadata: %+v", discovery)
	}
	if discovery.PushedAuthorizationRequestEndpoint != "" {
		t.Fatalf("unexpected PAR endpoint: %q", discovery.PushedAuthorizationRequestEndpoint)
	}
}

func TestFetchDiscoveryRequiresCoreEndpoints(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"issuer":"http://issuer"}`)
	}))
	defer server.Close()

	if _, err := FetchDiscovery(context.Background(), server.Client(), server.URL); err == nil {
		t.Fatal("expected missing endpoint error")
	}
}

func TestBuildAuthorizationURL(t *testing.T) {
	value, err := BuildAuthorizationURL(
		"https://issuer.example/authorize?prompt=login",
		"client id",
		"http://localhost:8081/callback",
		"state value",
		"nonce-value",
		"challenge-value",
	)
	if err != nil {
		t.Fatalf("BuildAuthorizationURL() error = %v", err)
	}
	parsed, err := url.Parse(value)
	if err != nil {
		t.Fatalf("url.Parse() error = %v", err)
	}
	query := parsed.Query()
	for key, want := range map[string]string{
		"prompt":                "login",
		"response_type":         "code",
		"client_id":             "client id",
		"redirect_uri":          "http://localhost:8081/callback",
		"scope":                 "openid profile email",
		"state":                 "state value",
		"nonce":                 "nonce-value",
		"code_challenge":        "challenge-value",
		"code_challenge_method": "S256",
	} {
		if got := query.Get(key); got != want {
			t.Errorf("query[%q] = %q, want %q", key, got, want)
		}
	}
}

func TestPushAuthorizationRequest(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		username, password, ok := r.BasicAuth()
		if !ok || username != "client%2Bname%40example.com" || password != "secret%26value%3D1" {
			t.Errorf("unexpected HTTP Basic credentials")
		}
		if err := r.ParseForm(); err != nil {
			t.Errorf("ParseForm() error = %v", err)
		}
		if got := r.Form.Get("scope"); got != "openid profile email" {
			t.Errorf("scope = %q", got)
		}
		if got := r.Form.Get("code_challenge_method"); got != "S256" {
			t.Errorf("code_challenge_method = %q", got)
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"request_uri":"urn:example:request-id","expires_in":90}`)
	}))
	defer server.Close()

	response, err := PushAuthorizationRequest(
		context.Background(), server.Client(), server.URL,
		"client+name@example.com", "secret&value=1", "http://localhost/callback",
		"state", "nonce", "challenge",
	)
	if err != nil {
		t.Fatalf("PushAuthorizationRequest() error = %v", err)
	}
	if response.RequestURI != "urn:example:request-id" || response.ExpiresIn != 90 {
		t.Fatalf("unexpected PAR response: %+v", response)
	}
}

func TestPushAuthorizationRequestError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"error":"invalid_request","error_description":"missing field"}`)
	}))
	defer server.Close()

	_, err := PushAuthorizationRequest(context.Background(), server.Client(), server.URL, "id", "secret", "http://localhost/callback", "s", "n", "c")
	var requestError *PARRequestError
	if !errors.As(err, &requestError) {
		t.Fatalf("error = %T %v, want PARRequestError", err, err)
	}
	if requestError.StatusCode != http.StatusBadRequest || requestError.OAuthError != "invalid_request" {
		t.Fatalf("unexpected PAR error: %+v", requestError)
	}
}

func TestBuildPARAuthorizationURL(t *testing.T) {
	value, err := BuildPARAuthorizationURL("https://issuer.example/authorize", "client", "urn:example:request-id")
	if err != nil {
		t.Fatalf("BuildPARAuthorizationURL() error = %v", err)
	}
	parsed, err := url.Parse(value)
	if err != nil {
		t.Fatalf("url.Parse() error = %v", err)
	}
	if parsed.Query().Get("client_id") != "client" || parsed.Query().Get("request_uri") != "urn:example:request-id" {
		t.Fatalf("unexpected PAR authorization query: %s", parsed.RawQuery)
	}
}

func TestExchangeCode(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Errorf("ParseForm() error = %v", err)
		}
		for key, want := range map[string]string{
			"grant_type":    "authorization_code",
			"code":          "authorization-code",
			"client_id":     "client-id",
			"client_secret": "client-secret",
			"redirect_uri":  "http://localhost:8081/callback",
			"code_verifier": "verifier",
		} {
			if got := r.Form.Get(key); got != want {
				t.Errorf("form[%q] = %q, want %q", key, got, want)
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(TokenResponse{
			AccessToken: "access-token", IDToken: "id-token", RefreshToken: "refresh-token", TokenType: "Bearer", ExpiresIn: 60,
		})
	}))
	defer server.Close()

	response, err := ExchangeCode(context.Background(), server.Client(), server.URL, "client-id", "client-secret", "authorization-code", "http://localhost:8081/callback", "verifier")
	if err != nil {
		t.Fatalf("ExchangeCode() error = %v", err)
	}
	if response.AccessToken != "access-token" || response.IDToken != "id-token" || response.RefreshToken != "refresh-token" || response.ExpiresIn != 60 {
		t.Fatalf("unexpected token response: %+v", response)
	}
	if strings.TrimSpace(response.TokenType) != "Bearer" {
		t.Fatalf("TokenType = %q", response.TokenType)
	}
}
