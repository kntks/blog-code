package bff

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwk"
	"oauth-dpop/internal/config"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/oauth"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/store"
)

const testClientSecret = "confidential-secret"

func TestConfidentialFlowKeepsCredentialsServerSideAndRetriesResourceNonce(t *testing.T) {
	privateKey, jwksBody := makeTestSigningKeys(t)
	var idp *httptest.Server
	var expectedNonce string
	var expectedJKT string
	var expectedChallenge string
	var tokenRequests int
	var revocationRequests int
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/realms/myrealm/.well-known/openid-configuration":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(oauth.Discovery{
				Issuer:                             idp.URL + "/realms/myrealm",
				AuthorizationEndpoint:              idp.URL + "/authorize",
				TokenEndpoint:                      idp.URL + "/token",
				RevocationEndpoint:                 idp.URL + "/revoke",
				JWKSURI:                            idp.URL + "/certs",
				PushedAuthorizationRequestEndpoint: idp.URL + "/par",
			})
		case "/certs":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(jwksBody)
		case "/token":
			tokenRequests++
			username, password, ok := r.BasicAuth()
			if !ok || username != "confidential-client" || password != "confidential-secret" {
				t.Errorf("token endpoint Basic credentials = %q/%q, ok = %t", username, password, ok)
			}
			if err := r.ParseForm(); err != nil {
				t.Errorf("ParseForm() error = %v", err)
			}
			if r.Form.Has("client_id") || r.Form.Has("client_secret") {
				t.Error("token request exposed client credentials in the form body")
			}
			proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{
				Method: http.MethodPost, TargetURI: idp.URL + "/token",
			})
			if err != nil || proof.Thumbprint != expectedJKT {
				t.Errorf("token endpoint Proof = %v, err = %v", proof, err)
			}
			if tokenRequests == 1 {
				if r.Form.Get("grant_type") != "authorization_code" || r.Form.Get("code") != "authorization-code" {
					t.Errorf("unexpected code-exchange form: %v", r.Form)
				}
				if r.Form.Get("redirect_uri") != "http://localhost:8081/callback" || r.Form.Get("code_verifier") == "" {
					t.Errorf("missing redirect URI or PKCE verifier: %v", r.Form)
				}
				if oauth.PKCEChallengeS256(r.Form.Get("code_verifier")) != expectedChallenge {
					t.Errorf("code verifier does not match the authorization request's PKCE challenge")
				}
				idToken := signTestIDToken(t, privateKey, idp.URL+"/realms/myrealm", "confidential-client", expectedNonce)
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(oauth.TokenResponse{
					AccessToken: "first-access-token", RefreshToken: "first-refresh-token", IDToken: idToken, TokenType: "DPoP", ExpiresIn: 60,
				})
				return
			}
			if r.Form.Get("grant_type") != "refresh_token" || r.Form.Get("refresh_token") != "first-refresh-token" {
				t.Errorf("unexpected refresh form: %v", r.Form)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(oauth.TokenResponse{
				AccessToken: "refreshed-access-token", RefreshToken: "rotated-refresh-token", TokenType: "DPoP", ExpiresIn: 60,
			})
		case "/revoke":
			revocationRequests++
			username, password, ok := r.BasicAuth()
			if !ok || username != "confidential-client" || password != "confidential-secret" {
				t.Errorf("revocation endpoint Basic credentials were not present")
			}
			if err := r.ParseForm(); err != nil {
				t.Errorf("ParseForm() error = %v", err)
			}
			if r.Form.Get("token") != "rotated-refresh-token" || r.Form.Get("token_type_hint") != "refresh_token" {
				t.Errorf("unexpected revocation form: %v", r.Form)
			}
			proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{
				Method: http.MethodPost, TargetURI: idp.URL + "/revoke",
			})
			if err != nil || proof.Thumbprint != expectedJKT {
				t.Errorf("revocation Proof = %v, err = %v", proof, err)
			}
			w.WriteHeader(http.StatusOK)
		default:
			t.Errorf("unexpected identity-provider path %q", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()

	issuer := idp.URL + "/realms/myrealm"
	jwks, err := jwk.Parse(jwksBody)
	if err != nil {
		t.Fatalf("jwk.Parse() error = %v", err)
	}
	var resourceRequests int
	var resourceServer *httptest.Server
	resourceServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		resourceRequests++
		if r.Method != http.MethodGet || r.URL.Path != "/users/me" {
			t.Errorf("resource request = %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Cookie") != "" || r.Header.Get("Origin") != "" {
			t.Error("browser cookie or Origin leaked to the Resource Server")
		}
		if r.Header.Get("Authorization") != "DPoP refreshed-access-token" {
			t.Errorf("Authorization = %q", r.Header.Get("Authorization"))
		}
		proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{
			Method: http.MethodGet, TargetURI: resourceServer.URL + "/users/me", AccessToken: "refreshed-access-token",
		})
		if err != nil || proof.Thumbprint != expectedJKT {
			t.Errorf("resource Proof = %v, err = %v", proof, err)
		}
		switch resourceRequests {
		case 1:
			if proof != nil && proof.Claims.Nonce != "" {
				t.Errorf("first resource Proof nonce = %q, want empty", proof.Claims.Nonce)
			}
			w.Header().Set("WWW-Authenticate", `DPoP error="use_dpop_nonce"`)
			w.Header().Set("DPoP-Nonce", "rs-nonce-one")
			w.WriteHeader(http.StatusUnauthorized)
		case 2:
			if proof == nil || proof.Claims.Nonce != "rs-nonce-one" {
				t.Errorf("retry nonce = %q, want rs-nonce-one", proof.Claims.Nonce)
			}
			w.Header().Set("DPoP-Nonce", "rs-nonce-two")
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"sub":"demo-user","audience":"dpop-api","resource":"dpop-api","private":"must-not-leak"}`)
		case 3:
			if proof == nil || proof.Claims.Nonce != "rs-nonce-two" {
				t.Errorf("next request nonce = %q, want rs-nonce-two", proof.Claims.Nonce)
			}
			w.Header().Set("DPoP-Nonce", "rs-nonce-three")
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"sub":"demo-user","audience":"dpop-api","resource":"dpop-api"}`)
		default:
			t.Errorf("unexpected resource request count %d", resourceRequests)
			http.Error(w, "too many calls", http.StatusInternalServerError)
		}
	}))
	defer resourceServer.Close()

	appConfig := config.ClientConfig{
		Profile:           config.ProfileConfidential,
		IssuerURL:         issuer,
		ClientID:          "confidential-client",
		ClientSecret:      testClientSecret,
		BaseURL:           "http://localhost:8081",
		ResourceServerURL: resourceServer.URL + "/users/me",
	}
	sessions := store.NewMemorySessionStore()
	handler, err := NewHandler(Options{
		Config:     appConfig,
		Discovery:  &oauth.Discovery{Issuer: issuer, AuthorizationEndpoint: idp.URL + "/authorize", TokenEndpoint: idp.URL + "/token", RevocationEndpoint: idp.URL + "/revoke"},
		JWKS:       jwks,
		HTTPClient: idp.Client(),
		Sessions:   sessions,
	})
	if err != nil {
		t.Fatalf("NewHandler() error = %v", err)
	}

	bootstrap := httptest.NewRecorder()
	handler.ServeHTTP(bootstrap, apiRequest(http.MethodGet, "/api/confidential/session", "", ""))
	if bootstrap.Code != http.StatusOK {
		t.Fatalf("session bootstrap status = %d, body %s", bootstrap.Code, bootstrap.Body.String())
	}
	if bootstrap.Header().Get("Access-Control-Allow-Origin") != allowedOrigin || bootstrap.Header().Get("Access-Control-Allow-Credentials") != "true" || bootstrap.Header().Get("Vary") != "Origin" {
		t.Fatalf("missing credentialed CORS headers: %v", bootstrap.Header())
	}
	cookie := bootstrap.Result().Cookies()[0]
	if cookie.Name != sessionCookie || !cookie.HttpOnly || cookie.Secure || cookie.SameSite != http.SameSiteLaxMode || cookie.MaxAge < 1 || cookie.MaxAge > int(session.SessionTTL.Seconds()) {
		t.Fatalf("unexpected session cookie policy: %+v", cookie)
	}
	var initial sessionResponse
	if err := json.Unmarshal(bootstrap.Body.Bytes(), &initial); err != nil {
		t.Fatal(err)
	}
	if initial.CSRFToken == "" || initial.Authenticated {
		t.Fatalf("unexpected bootstrap response: %+v", initial)
	}
	if strings.Contains(bootstrap.Body.String(), "access-token") || strings.Contains(bootstrap.Body.String(), "refresh-token") {
		t.Fatal("session bootstrap exposed OAuth tokens")
	}

	start := httptest.NewRecorder()
	handler.ServeHTTP(start, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, initial.CSRFToken))
	if start.Code != http.StatusOK {
		t.Fatalf("login start status = %d, body %s", start.Code, start.Body.String())
	}
	var authResponse authorizationResponse
	if err := json.Unmarshal(start.Body.Bytes(), &authResponse); err != nil {
		t.Fatal(err)
	}
	authorizationURL, err := url.Parse(authResponse.AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	authorizationQuery := authorizationURL.Query()
	if authorizationQuery.Get("client_id") != appConfig.ClientID || authorizationQuery.Get("redirect_uri") != appConfig.RedirectURL() || authorizationQuery.Get("scope") != "openid profile email" || authorizationQuery.Get("code_challenge_method") != "S256" {
		t.Fatalf("unexpected authorization request: %s", authorizationURL)
	}
	expectedNonce = authorizationQuery.Get("nonce")
	expectedJKT = authorizationQuery.Get("dpop_jkt")
	expectedChallenge = authorizationQuery.Get("code_challenge")
	if expectedNonce == "" || expectedJKT == "" || authorizationQuery.Get("state") == "" || authorizationQuery.Get("code_challenge") == "" {
		t.Fatalf("authorization request is missing state, nonce, PKCE, or dpop_jkt: %s", authorizationURL)
	}
	if strings.Contains(start.Body.String(), "confidential-secret") || strings.Contains(start.Body.String(), "verifier") {
		t.Fatal("authorization response exposed the client secret or PKCE verifier")
	}

	secondStart := httptest.NewRecorder()
	handler.ServeHTTP(secondStart, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, initial.CSRFToken))
	if secondStart.Code != http.StatusOK {
		t.Fatalf("second login start status = %d", secondStart.Code)
	}
	var secondAuthorization authorizationResponse
	if err := json.Unmarshal(secondStart.Body.Bytes(), &secondAuthorization); err != nil {
		t.Fatal(err)
	}
	secondURL, err := url.Parse(secondAuthorization.AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	if secondURL.Query().Get("state") == authorizationQuery.Get("state") || secondURL.Query().Get("dpop_jkt") != expectedJKT {
		t.Fatalf("concurrent authorization transaction did not keep independent state and the session key: %s", secondURL)
	}

	callbackURL := "/callback?code=authorization-code&state=" + url.QueryEscape(authorizationQuery.Get("state"))
	callback := httptest.NewRecorder()
	callbackRequest := httptest.NewRequest(http.MethodGet, callbackURL, nil)
	callbackRequest.AddCookie(cookie)
	handler.ServeHTTP(callback, callbackRequest)
	if callback.Code != http.StatusSeeOther || callback.Header().Get("Location") != allowedOrigin+"/confidential?auth=success" {
		t.Fatalf("callback response = %d, Location %q", callback.Code, callback.Header().Get("Location"))
	}
	if strings.Contains(callback.Body.String(), "first-access-token") || strings.Contains(callback.Body.String(), "first-refresh-token") {
		t.Fatal("callback exposed OAuth tokens")
	}

	state, err := sessions.Get(cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := state.Transactions[secondURL.Query().Get("state")]; !ok {
		t.Fatal("callback consumed a different state-keyed transaction")
	}
	status := httptest.NewRecorder()
	handler.ServeHTTP(status, apiRequest(http.MethodGet, "/api/confidential/session", cookie.Value, ""))
	var authenticated sessionResponse
	if err := json.Unmarshal(status.Body.Bytes(), &authenticated); err != nil {
		t.Fatal(err)
	}
	if !authenticated.Authenticated || authenticated.AccessTokenExpiresAt == "" {
		t.Fatalf("session was not marked authenticated: %+v", authenticated)
	}
	if len(authenticated.Traces) != 3 || authenticated.Traces[0].Scenario != "confidential" || authenticated.Traces[2].ProtocolStep != "token_exchange" {
		t.Fatalf("confidential learning traces = %+v", authenticated.Traces)
	}
	if strings.Contains(status.Body.String(), "first-access-token") || strings.Contains(status.Body.String(), "first-refresh-token") {
		t.Fatal("session status exposed OAuth tokens")
	}

	refresh := httptest.NewRecorder()
	handler.ServeHTTP(refresh, apiRequest(http.MethodPost, "/api/confidential/refresh", cookie.Value, initial.CSRFToken))
	if refresh.Code != http.StatusOK || strings.Contains(refresh.Body.String(), "refreshed-access-token") || strings.Contains(refresh.Body.String(), "rotated-refresh-token") {
		t.Fatalf("refresh response = %d, body %s", refresh.Code, refresh.Body.String())
	}

	for call := 0; call < 2; call++ {
		resourceResponse := httptest.NewRecorder()
		handler.ServeHTTP(resourceResponse, apiRequest(http.MethodPost, "/api/confidential/resource", cookie.Value, initial.CSRFToken))
		if resourceResponse.Code != http.StatusOK {
			t.Fatalf("resource call %d status = %d, body %s", call+1, resourceResponse.Code, resourceResponse.Body.String())
		}
		if !strings.Contains(resourceResponse.Body.String(), `"resource":"dpop-api"`) || strings.Contains(resourceResponse.Body.String(), "must-not-leak") || strings.Contains(resourceResponse.Body.String(), "refreshed-access-token") {
			t.Fatalf("resource response was not sanitized: %s", resourceResponse.Body.String())
		}
	}
	if resourceRequests != 3 {
		t.Fatalf("Resource Server requests = %d, want 3 (one nonce retry plus one subsequent request)", resourceRequests)
	}

	logout := httptest.NewRecorder()
	handler.ServeHTTP(logout, apiRequest(http.MethodPost, "/api/confidential/logout", cookie.Value, initial.CSRFToken))
	if logout.Code != http.StatusOK || revocationRequests != 1 || strings.Contains(logout.Body.String(), "rotated-refresh-token") {
		t.Fatalf("logout status = %d, revocations = %d, body %s", logout.Code, revocationRequests, logout.Body.String())
	}
	if got := logout.Result().Cookies(); len(got) != 1 || got[0].Name != sessionCookie || got[0].MaxAge >= 0 {
		t.Fatalf("logout did not expire the session cookie: %+v", got)
	}
	if _, err := sessions.Get(cookie.Value); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("session remains after logout, error = %v", err)
	}
	if tokenRequests != 2 {
		t.Fatalf("token endpoint requests = %d, want code exchange and refresh", tokenRequests)
	}
}

func TestBFFRejectsForeignOriginAndMissingCSRF(t *testing.T) {
	handler := testHandler(t, nil, nil)

	foreign := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/api/confidential/session", nil)
	request.Header.Set("Origin", "http://evil.example")
	handler.ServeHTTP(foreign, request)
	if foreign.Code != http.StatusForbidden || foreign.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("foreign Origin status/allow-origin = %d/%q", foreign.Code, foreign.Header().Get("Access-Control-Allow-Origin"))
	}

	bootstrap := httptest.NewRecorder()
	handler.ServeHTTP(bootstrap, apiRequest(http.MethodGet, "/api/confidential/session", "", ""))
	cookie := bootstrap.Result().Cookies()[0]
	missingCSRF := httptest.NewRecorder()
	handler.ServeHTTP(missingCSRF, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, ""))
	if missingCSRF.Code != http.StatusForbidden || missingCSRF.Header().Get("Access-Control-Allow-Origin") != allowedOrigin {
		t.Fatalf("missing-CSRF status/allow-origin = %d/%q", missingCSRF.Code, missingCSRF.Header().Get("Access-Control-Allow-Origin"))
	}
}

func TestBFFPreflightAllowsOnlyTheConfiguredBrowserHeaders(t *testing.T) {
	handler := testHandler(t, nil, nil)
	request := httptest.NewRequest(http.MethodOptions, "/api/confidential/login", nil)
	request.Header.Set("Origin", allowedOrigin)
	request.Header.Set("Access-Control-Request-Method", "POST")
	request.Header.Set("Access-Control-Request-Headers", "content-type, x-csrf-token")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent || response.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("preflight status/credentials = %d/%q", response.Code, response.Header().Get("Access-Control-Allow-Credentials"))
	}
	if got := response.Header().Get("Access-Control-Allow-Headers"); !strings.Contains(strings.ToLower(got), "x-csrf-token") {
		t.Fatalf("preflight does not allow CSRF header: %q", got)
	}
}

func TestCallbackConsumesStateOnlyOnce(t *testing.T) {
	privateKey, jwksBody := makeTestSigningKeys(t)
	var idp *httptest.Server
	var nonce string
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/token":
			idToken := signTestIDToken(t, privateKey, idp.URL+"/realms/myrealm", "confidential-client", nonce)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(oauth.TokenResponse{AccessToken: "a", RefreshToken: "r", IDToken: idToken, TokenType: "DPoP", ExpiresIn: 60})
		case "/certs":
			_, _ = w.Write(jwksBody)
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()
	jwks, err := jwk.Parse(jwksBody)
	if err != nil {
		t.Fatal(err)
	}
	appConfig := config.ClientConfig{Profile: config.ProfileConfidential, IssuerURL: idp.URL + "/realms/myrealm", ClientID: "confidential-client", ClientSecret: testClientSecret, BaseURL: "http://localhost:8081", ResourceServerURL: "http://localhost:8082/users/me"}
	handler, err := NewHandler(Options{
		Config: appConfig, Discovery: &oauth.Discovery{Issuer: idp.URL + "/realms/myrealm", AuthorizationEndpoint: idp.URL + "/authorize", TokenEndpoint: idp.URL + "/token"},
		JWKS: jwks, HTTPClient: idp.Client(), Sessions: store.NewMemorySessionStore(),
	})
	if err != nil {
		t.Fatal(err)
	}
	bootstrap := httptest.NewRecorder()
	handler.ServeHTTP(bootstrap, apiRequest(http.MethodGet, "/api/confidential/session", "", ""))
	cookie := bootstrap.Result().Cookies()[0]
	var sessionInfo sessionResponse
	if err := json.Unmarshal(bootstrap.Body.Bytes(), &sessionInfo); err != nil {
		t.Fatal(err)
	}
	started := httptest.NewRecorder()
	handler.ServeHTTP(started, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, sessionInfo.CSRFToken))
	var auth authorizationResponse
	if err := json.Unmarshal(started.Body.Bytes(), &auth); err != nil {
		t.Fatal(err)
	}
	parsed, err := url.Parse(auth.AuthorizationURL)
	if err != nil {
		t.Fatal(err)
	}
	nonce = parsed.Query().Get("nonce")
	callbackURL := "/callback?code=one-time-code&state=" + url.QueryEscape(parsed.Query().Get("state"))
	first := httptest.NewRecorder()
	firstRequest := httptest.NewRequest(http.MethodGet, callbackURL, nil)
	firstRequest.AddCookie(cookie)
	handler.ServeHTTP(first, firstRequest)
	if first.Code != http.StatusSeeOther || !strings.HasSuffix(first.Header().Get("Location"), "auth=success") {
		t.Fatalf("first callback = %d %q", first.Code, first.Header().Get("Location"))
	}
	second := httptest.NewRecorder()
	secondRequest := httptest.NewRequest(http.MethodGet, callbackURL, nil)
	secondRequest.AddCookie(cookie)
	handler.ServeHTTP(second, secondRequest)
	if second.Code != http.StatusSeeOther || !strings.HasSuffix(second.Header().Get("Location"), "auth=failed") {
		t.Fatalf("replayed callback = %d %q", second.Code, second.Header().Get("Location"))
	}
}

func testHandler(t *testing.T, sessions session.Store, client *http.Client) *Handler {
	t.Helper()
	if sessions == nil {
		sessions = store.NewMemorySessionStore()
	}
	if client == nil {
		client = http.DefaultClient
	}
	_, jwksBody := makeTestSigningKeys(t)
	keys, err := jwk.Parse(jwksBody)
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHandler(Options{
		Config: config.ClientConfig{
			Profile: config.ProfileConfidential, IssuerURL: "http://issuer.example/realms/test", ClientID: "test-client",
			BaseURL: "http://localhost:8081", ResourceServerURL: "http://localhost:8082/users/me",
			ClientSecret: testClientSecret,
		},
		Discovery: &oauth.Discovery{Issuer: "http://issuer.example/realms/test", AuthorizationEndpoint: "http://issuer.example/auth", TokenEndpoint: "http://issuer.example/token"},
		JWKS:      keys, HTTPClient: client, Sessions: sessions,
	})
	if err != nil {
		t.Fatal(err)
	}
	return handler
}

func apiRequest(method, path, cookieValue, csrfToken string) *http.Request {
	request := httptest.NewRequest(method, path, nil)
	request.Header.Set("Origin", allowedOrigin)
	if cookieValue != "" {
		request.AddCookie(&http.Cookie{Name: sessionCookie, Value: cookieValue})
	}
	if csrfToken != "" {
		request.Header.Set(csrfHeader, csrfToken)
	}
	return request
}

func makeTestSigningKeys(t *testing.T) (*rsa.PrivateKey, []byte) {
	t.Helper()
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	exponent := big.NewInt(int64(privateKey.PublicKey.E)).Bytes()
	body, err := json.Marshal(map[string]any{"keys": []map[string]string{{
		"kty": "RSA", "use": "sig", "kid": "bff-test-key", "alg": "RS256",
		"n": base64.RawURLEncoding.EncodeToString(privateKey.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(exponent),
	}}})
	if err != nil {
		t.Fatal(err)
	}
	return privateKey, body
}

func signTestIDToken(t *testing.T, privateKey *rsa.PrivateKey, issuer, audience, nonce string) string {
	t.Helper()
	now := time.Now()
	header, err := json.Marshal(map[string]string{"alg": "RS256", "kid": "bff-test-key", "typ": "JWT"})
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(map[string]any{
		"iss": issuer, "sub": "demo-user", "aud": audience, "iat": now.Unix(), "exp": now.Add(time.Minute).Unix(), "nonce": nonce,
	})
	if err != nil {
		t.Fatal(err)
	}
	unsigned := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
	digest := sha256.Sum256([]byte(unsigned))
	signature, err := rsa.SignPKCS1v15(rand.Reader, privateKey, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprintf("%s.%s", unsigned, base64.RawURLEncoding.EncodeToString(signature))
}
