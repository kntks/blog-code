package bff

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/lestrrat-go/jwx/v3/jwk"
	"oauth-dpop/internal/config"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/oauth"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/store"
)

const testPARClientSecret = "par-secret"

func TestPARBodyBindingModesUsePushedAuthorizationRequestURI(t *testing.T) {
	for _, mode := range []oauth.PARBindingMode{oauth.PARBindingBody, oauth.PARBindingHeader, oauth.PARBindingBoth} {
		t.Run(string(mode), func(t *testing.T) {
			var parForm url.Values
			var parThumbprint string
			idp, handler, sessions := newPARTestHarness(t, func(server *httptest.Server, w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/par" {
					http.NotFound(w, r)
					return
				}
				if r.Method != http.MethodPost {
					t.Errorf("PAR method = %s, want POST", r.Method)
				}
				username, password, ok := r.BasicAuth()
				if !ok || username != "par-client" || password != "par-secret" {
					t.Errorf("PAR Basic credentials = %q/%q, ok = %t", username, password, ok)
				}
				if err := r.ParseForm(); err != nil {
					t.Errorf("ParseForm() error = %v", err)
				}
				parForm = r.Form
				if r.Form.Get("grant_type") != "" || r.Form.Has("client_secret") {
					t.Error("PAR request contained an unexpected grant or client secret")
				}
				if proof := r.Header.Get("DPoP"); proof != "" {
					validated, err := dpop.ValidateProof(proof, dpop.ValidationContext{Method: http.MethodPost, TargetURI: server.URL + "/par"})
					if err != nil {
						t.Errorf("invalid PAR DPoP Proof: %v", err)
					} else {
						parThumbprint = validated.Thumbprint
					}
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_, _ = io.WriteString(w, `{"request_uri":"urn:ietf:params:oauth:request_uri:opaque-value","expires_in":90}`)
			})
			defer idp.Close()

			login, cookie := startPARLogin(t, handler, mode, false)
			if login.Code != http.StatusOK {
				t.Fatalf("PAR login status = %d, body = %s", login.Code, login.Body.String())
			}
			var response authorizationResponse
			if err := json.Unmarshal(login.Body.Bytes(), &response); err != nil {
				t.Fatal(err)
			}
			if response.PARBindingMode != mode || response.RequestURIExpires != 90 {
				t.Fatalf("PAR result metadata = %+v", response)
			}
			authorizationURL, err := url.Parse(response.AuthorizationURL)
			if err != nil {
				t.Fatal(err)
			}
			if authorizationURL.Query().Get("client_id") != "par-client" || authorizationURL.Query().Get("request_uri") != "urn:ietf:params:oauth:request_uri:opaque-value" {
				t.Fatalf("authorization URL did not use PAR request_uri: %s", authorizationURL)
			}
			for _, forbidden := range []string{"state", "nonce", "code_challenge", "dpop_jkt", "request"} {
				if authorizationURL.Query().Has(forbidden) {
					t.Errorf("front-channel URL leaked %q", forbidden)
				}
			}

			stored, err := sessions.Get(cookie.Value)
			if err != nil {
				t.Fatal(err)
			}
			if len(stored.Transactions) != 1 {
				t.Fatalf("stored authorization transactions = %d, want one", len(stored.Transactions))
			}
			for state, transaction := range stored.Transactions {
				if parForm.Get("state") != state || parForm.Get("nonce") != transaction.Nonce || parForm.Get("code_challenge") != oauth.PKCEChallengeS256(transaction.PKCEVerifier) {
					t.Fatal("PAR request did not carry the server-owned OAuth transaction")
				}
				wantBody := mode == oauth.PARBindingBody || mode == oauth.PARBindingBoth
				if wantBody && parForm.Get("dpop_jkt") != stored.DPoPKey.Thumbprint() {
					t.Fatalf("body dpop_jkt = %q, want session key thumbprint", parForm.Get("dpop_jkt"))
				}
				if !wantBody && parForm.Get("dpop_jkt") != "" {
					t.Fatalf("unexpected body dpop_jkt %q", parForm.Get("dpop_jkt"))
				}
				wantHeader := mode == oauth.PARBindingHeader || mode == oauth.PARBindingBoth
				if wantHeader && parThumbprint != stored.DPoPKey.Thumbprint() {
					t.Fatalf("PAR Proof thumbprint = %q, want session key", parThumbprint)
				}
				if !wantHeader && parThumbprint != "" {
					t.Fatalf("unexpected PAR Proof thumbprint %q", parThumbprint)
				}
			}
			if strings.Contains(login.Body.String(), "par-secret") {
				t.Fatal("BFF response leaked the client secret")
			}
		})
	}
}

func TestPARBindingMismatchIsRejectedWithSanitizedResult(t *testing.T) {
	parRequests := 0
	idp, handler, sessions := newPARTestHarness(t, func(_ *httptest.Server, w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/par" {
			parRequests++
		}
		http.NotFound(w, r)
	})
	defer idp.Close()

	response, cookie := startPARLogin(t, handler, oauth.PARBindingBoth, true)
	if response.Code != http.StatusBadRequest || strings.TrimSpace(response.Body.String()) != `{"error":"par_binding_mismatch"}` {
		t.Fatalf("mismatch response = %d %s", response.Code, response.Body.String())
	}
	if parRequests != 0 {
		t.Fatalf("mismatched request reached the PAR endpoint %d times", parRequests)
	}
	stored, err := sessions.Get(cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored.Transactions) != 0 {
		t.Fatalf("mismatch left %d pending transactions", len(stored.Transactions))
	}
}

func TestPARFlowPreservesThePushedKeyBinding(t *testing.T) {
	for _, mode := range []oauth.PARBindingMode{oauth.PARBindingBody, oauth.PARBindingHeader, oauth.PARBindingBoth} {
		t.Run(string(mode), func(t *testing.T) { testPARFlow(t, mode) })
	}
}

func testPARFlow(t *testing.T, mode oauth.PARBindingMode) {
	t.Helper()
	privateKey, jwksBody := makeTestSigningKeys(t)
	var expectedNonce, expectedThumbprint, expectedChallenge string
	var parRequests, tokenRequests, revocationRequests int
	var resourceRequests int
	var firstResourceJTI string
	var idp *httptest.Server
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/par":
			parRequests++
			if err := r.ParseForm(); err != nil {
				t.Errorf("PAR ParseForm() error = %v", err)
			}
			username, password, ok := r.BasicAuth()
			if !ok || username != "par-client" || password != "par-secret" {
				t.Errorf("PAR Basic credentials = %q/%q, ok = %t", username, password, ok)
			}
			if mode == oauth.PARBindingBody || mode == oauth.PARBindingBoth {
				expectedThumbprint = r.Form.Get("dpop_jkt")
				if expectedThumbprint == "" {
					t.Error("missing PAR body binding")
				}
			} else if r.Form.Has("dpop_jkt") {
				t.Error("header-only mode included body binding")
			}
			if mode == oauth.PARBindingHeader || mode == oauth.PARBindingBoth {
				proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{Method: http.MethodPost, TargetURI: idp.URL + "/par"})
				if err != nil {
					t.Errorf("PAR Proof error = %v", err)
					return
				}
				if mode == oauth.PARBindingBoth && proof.Thumbprint != expectedThumbprint {
					t.Error("combined binding body/header mismatch")
				}
				expectedThumbprint = proof.Thumbprint
			} else if r.Header.Get("DPoP") != "" {
				t.Error("body-only mode included a PAR Proof")
			}
			expectedNonce = r.Form.Get("nonce")
			expectedChallenge = r.Form.Get("code_challenge")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_, _ = io.WriteString(w, `{"request_uri":"urn:par:opaque","expires_in":90}`)
		case "/token":
			tokenRequests++
			username, password, ok := r.BasicAuth()
			if !ok || username != "par-client" || password != "par-secret" {
				t.Errorf("token Basic credentials = %q/%q, ok = %t", username, password, ok)
			}
			if err := r.ParseForm(); err != nil {
				t.Errorf("token ParseForm() error = %v", err)
			}
			proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{Method: http.MethodPost, TargetURI: idp.URL + "/token"})
			if err != nil || proof.Thumbprint != expectedThumbprint {
				t.Errorf("token Proof = %v, err = %v; want PAR thumbprint %q", proof, err, expectedThumbprint)
			}
			w.Header().Set("Content-Type", "application/json")
			switch r.Form.Get("grant_type") {
			case "authorization_code":
				if r.Form.Get("code") != "one-time-code" || oauth.PKCEChallengeS256(r.Form.Get("code_verifier")) != expectedChallenge {
					t.Error("authorization-code exchange did not match the pushed code and PKCE challenge")
				}
				idToken := signTestIDToken(t, privateKey, idp.URL+"/realms/myrealm", "par-client", expectedNonce)
				_ = json.NewEncoder(w).Encode(oauth.TokenResponse{AccessToken: "par-access", RefreshToken: "par-refresh", IDToken: idToken, TokenType: "DPoP", ExpiresIn: 60})
			case "refresh_token":
				if r.Form.Get("refresh_token") != "par-refresh" {
					t.Errorf("refresh token = %q", r.Form.Get("refresh_token"))
				}
				_ = json.NewEncoder(w).Encode(oauth.TokenResponse{AccessToken: "par-access-refreshed", RefreshToken: "par-refresh-rotated", TokenType: "DPoP", ExpiresIn: 60})
			default:
				t.Errorf("unexpected token grant %q", r.Form.Get("grant_type"))
				http.Error(w, "unsupported grant", http.StatusBadRequest)
			}
		case "/revoke":
			revocationRequests++
			if err := r.ParseForm(); err != nil {
				t.Errorf("revocation ParseForm() error = %v", err)
			}
			proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{Method: http.MethodPost, TargetURI: idp.URL + "/revoke"})
			if err != nil || proof.Thumbprint != expectedThumbprint {
				t.Errorf("revocation Proof = %v, err = %v; want PAR thumbprint %q", proof, err, expectedThumbprint)
			}
			if r.Form.Get("token") != "par-refresh-rotated" || r.Form.Get("token_type_hint") != "refresh_token" {
				t.Errorf("unexpected revocation form: %v", r.Form)
			}
			w.WriteHeader(http.StatusOK)
		case "/certs":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(jwksBody)
		default:
			http.NotFound(w, r)
		}
	}))
	defer idp.Close()

	resourceServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		resourceRequests++
		if r.Method != http.MethodGet || r.URL.Path != "/users/me" {
			t.Errorf("resource request = %s %s", r.Method, r.URL.Path)
		}
		proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{
			Method: http.MethodGet, TargetURI: resourceServerURL(r), AccessToken: "par-access-refreshed",
		})
		if err != nil || proof.Thumbprint != expectedThumbprint {
			t.Errorf("resource Proof = %v, err = %v; want PAR thumbprint %q", proof, err, expectedThumbprint)
		}
		if r.Header.Get("Authorization") != "DPoP par-access-refreshed" {
			t.Errorf("resource Authorization = %q", r.Header.Get("Authorization"))
		}
		switch resourceRequests {
		case 1:
			if proof != nil {
				firstResourceJTI = proof.Claims.JTI
			}
			w.Header().Set("WWW-Authenticate", `DPoP error="use_dpop_nonce"`)
			w.Header().Set("DPoP-Nonce", "par-rs-nonce")
			w.WriteHeader(http.StatusUnauthorized)
		case 2:
			if proof != nil && proof.Claims.JTI == firstResourceJTI {
				t.Error("nonce retry reused the original Proof")
			}
			if proof == nil || proof.Claims.Nonce != "par-rs-nonce" {
				t.Errorf("resource retry nonce = %v", proof)
			}
			w.Header().Set("DPoP-Nonce", "par-next-nonce")
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"sub":"par-user","audience":"dpop-api","resource":"dpop-api"}`)
		default:
			t.Errorf("unexpected resource request count %d", resourceRequests)
			http.Error(w, "too many requests", http.StatusInternalServerError)
		}
	}))
	defer resourceServer.Close()

	keys, err := jwk.Parse(jwksBody)
	if err != nil {
		t.Fatal(err)
	}
	issuer := idp.URL + "/realms/myrealm"
	appConfig := config.ClientConfig{
		Profile: config.ProfileConfidentialPAR, IssuerURL: issuer, ClientID: "par-client", ClientSecret: testPARClientSecret,
		BaseURL: "http://localhost:8081", ResourceServerURL: resourceServer.URL + "/users/me",
	}
	sessions := store.NewMemorySessionStore()
	handler, err := NewHandler(Options{
		Config: appConfig,
		Discovery: &oauth.Discovery{
			Issuer: issuer, AuthorizationEndpoint: idp.URL + "/authorize", TokenEndpoint: idp.URL + "/token",
			RevocationEndpoint: idp.URL + "/revoke", PushedAuthorizationRequestEndpoint: idp.URL + "/par", JWKSURI: idp.URL + "/certs",
		},
		JWKS: keys, HTTPClient: idp.Client(), Sessions: sessions,
	})
	if err != nil {
		t.Fatal(err)
	}

	login, cookie := startPARLogin(t, handler, mode, false)
	if login.Code != http.StatusOK {
		t.Fatalf("login = %d %s", login.Code, login.Body.String())
	}
	stored, err := sessions.Get(cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	if stored.DPoPKey.Thumbprint() != expectedThumbprint {
		t.Fatalf("stored session key thumbprint = %q, PAR binding = %q", stored.DPoPKey.Thumbprint(), expectedThumbprint)
	}
	var callbackState string
	for state := range stored.Transactions {
		callbackState = state
	}
	callback := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/callback?code=one-time-code&state="+url.QueryEscape(callbackState), nil)
	request.AddCookie(&http.Cookie{Name: sessionCookie, Value: cookie.Value})
	handler.ServeHTTP(callback, request)
	if callback.Code != http.StatusSeeOther || callback.Header().Get("Location") != allowedOrigin+"/confidential-par?auth=success" {
		t.Fatalf("callback response = %d %q", callback.Code, callback.Header().Get("Location"))
	}

	stored, err = sessions.Get(cookie.Value)
	if err != nil || stored.AccessToken != "par-access" || stored.RefreshToken != "par-refresh" || stored.DPoPKey.Thumbprint() != expectedThumbprint {
		t.Fatalf("PAR callback did not preserve its bound session: session=%+v err=%v", stored, err)
	}
	if len(stored.Traces) != 2 || stored.Traces[0].Scenario != "confidential-par" || stored.Traces[0].ProtocolStep != "pushed_authorization_request" || stored.Traces[1].ProtocolStep != "token_exchange" {
		t.Fatalf("PAR learning traces = %+v", stored.Traces)
	}
	csrf := stored.CSRFToken
	refresh := httptest.NewRecorder()
	handler.ServeHTTP(refresh, apiRequest(http.MethodPost, "/api/confidential-par/refresh", cookie.Value, csrf))
	if refresh.Code != http.StatusOK {
		t.Fatalf("PAR refresh = %d %s", refresh.Code, refresh.Body.String())
	}
	stored, err = sessions.Get(cookie.Value)
	if err != nil || stored.AccessToken != "par-access-refreshed" || stored.RefreshToken != "par-refresh-rotated" || stored.DPoPKey.Thumbprint() != expectedThumbprint {
		t.Fatalf("PAR refresh changed the DPoP binding: session=%+v err=%v", stored, err)
	}
	resource := httptest.NewRecorder()
	handler.ServeHTTP(resource, apiRequest(http.MethodPost, "/api/confidential-par/resource", cookie.Value, csrf))
	if resource.Code != http.StatusOK || !strings.Contains(resource.Body.String(), `"resource":"dpop-api"`) || strings.Contains(resource.Body.String(), "par-access") {
		t.Fatalf("PAR resource response = %d %s", resource.Code, resource.Body.String())
	}
	if resourceRequests != 2 {
		t.Fatalf("resource requests = %d, want nonce challenge and one retry", resourceRequests)
	}
	stored, err = sessions.Get(cookie.Value)
	if err != nil || stored.ResourceNonce != "par-next-nonce" {
		t.Fatalf("rotated resource nonce not stored: session=%+v err=%v", stored, err)
	}
	logout := httptest.NewRecorder()
	handler.ServeHTTP(logout, apiRequest(http.MethodPost, "/api/confidential-par/logout", cookie.Value, csrf))
	if logout.Code != http.StatusOK || revocationRequests != 1 || tokenRequests != 2 || parRequests != 1 {
		t.Fatalf("PAR lifecycle counts/status = %d/%d/%d/%d", logout.Code, parRequests, tokenRequests, revocationRequests)
	}
	if _, err := sessions.Get(cookie.Value); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("PAR session remains after logout: %v", err)
	}
}

func TestPARFlowRejectsInvalidInputWithoutFallback(t *testing.T) {
	requests := 0
	idp, handler, sessions := newPARTestHarness(t, func(_ *httptest.Server, w http.ResponseWriter, _ *http.Request) {
		requests++
		http.Error(w, "unexpected request", http.StatusInternalServerError)
	})
	defer idp.Close()
	for _, body := range []string{
		`{}`, `{"bindingMode":"unknown"}`,
		`{"bindingMode":"body","simulateMismatch":true}`,
		`{"bindingMode":"header","simulateMismatch":true}`,
		`{"bindingMode":"both","client_secret":"browser-secret"}`,
		`{"bindingMode":"both"} {}`, `{"bindingMode":"both"} trailing`,
		`{"bindingMode":"both","padding":"` + strings.Repeat("x", 4096) + `"}`,
	} {
		t.Run(body[:min(len(body), 80)], func(t *testing.T) {
			response, cookie := startPARLoginBody(t, handler, body)
			if response.Code != http.StatusBadRequest || strings.TrimSpace(response.Body.String()) != `{"error":"invalid_par_binding"}` {
				t.Fatalf("invalid input response = %d %s", response.Code, response.Body.String())
			}
			stored, err := sessions.Get(cookie.Value)
			if err != nil || len(stored.Transactions) != 0 {
				t.Fatalf("invalid input left a transaction: session=%+v err=%v", stored, err)
			}
		})
	}
	if requests != 0 {
		t.Fatalf("invalid input triggered %d upstream requests", requests)
	}
}

func TestPARFlowFailureDoesNotFallBackToDirectAuthorization(t *testing.T) {
	requests := 0
	idp, handler, sessions := newPARTestHarness(t, func(_ *httptest.Server, w http.ResponseWriter, r *http.Request) {
		requests++
		if r.URL.Path != "/par" {
			t.Errorf("unexpected upstream path %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = io.WriteString(w, `{"error":"invalid_request","error_description":"sensitive upstream details"}`)
	})
	defer idp.Close()
	response, cookie := startPARLogin(t, handler, oauth.PARBindingBoth, false)
	if requests != 1 || response.Code != http.StatusBadGateway || strings.TrimSpace(response.Body.String()) != `{"error":"par_request_failed"}` {
		t.Fatalf("PAR failure = %d %s, requests=%d", response.Code, response.Body.String(), requests)
	}
	stored, err := sessions.Get(cookie.Value)
	if err != nil || len(stored.Transactions) != 0 {
		t.Fatalf("PAR failure left a transaction: session=%+v err=%v", stored, err)
	}
}

func TestPARFlowRequiresDiscoveryEndpoint(t *testing.T) {
	idp, handler, _ := newPARTestHarness(t, func(_ *httptest.Server, w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) })
	defer idp.Close()
	for _, endpoint := range []string{"", "/par", "file:///par"} {
		discovery := *handler.discovery
		discovery.PushedAuthorizationRequestEndpoint = endpoint
		_, err := NewHandler(Options{Config: handler.config, Discovery: &discovery, JWKS: handler.jwks, Sessions: handler.sessions})
		if err == nil {
			t.Errorf("PAR profile accepted endpoint %q", endpoint)
		}
	}
}

func resourceServerURL(r *http.Request) string {
	return "http://" + r.Host + r.URL.RequestURI()
}

func newPARTestHarness(t *testing.T, identityProvider func(*httptest.Server, http.ResponseWriter, *http.Request)) (*httptest.Server, *Handler, *store.MemorySessionStore) {
	t.Helper()
	_, jwksBody := makeTestSigningKeys(t)
	var idp *httptest.Server
	idp = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/certs" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(jwksBody)
			return
		}
		identityProvider(idp, w, r)
	}))
	keys, err := jwk.Parse(jwksBody)
	if err != nil {
		idp.Close()
		t.Fatal(err)
	}
	issuer := idp.URL + "/realms/myrealm"
	sessions := store.NewMemorySessionStore()
	handler, err := NewHandler(Options{
		Config: config.ClientConfig{
			Profile: config.ProfileConfidentialPAR, IssuerURL: issuer, ClientID: "par-client", ClientSecret: testPARClientSecret,
			BaseURL: "http://localhost:8081", ResourceServerURL: "http://localhost:8082/users/me",
		},
		Discovery: &oauth.Discovery{
			Issuer: issuer, AuthorizationEndpoint: idp.URL + "/authorize", TokenEndpoint: idp.URL + "/token",
			PushedAuthorizationRequestEndpoint: idp.URL + "/par", JWKSURI: idp.URL + "/certs",
		},
		JWKS: keys, HTTPClient: idp.Client(), Sessions: sessions,
	})
	if err != nil {
		idp.Close()
		t.Fatal(err)
	}
	return idp, handler, sessions
}

func startPARLogin(t *testing.T, handler *Handler, mode oauth.PARBindingMode, mismatch bool) (*httptest.ResponseRecorder, *http.Cookie) {
	t.Helper()
	body, err := json.Marshal(parLoginRequest{BindingMode: mode, SimulateMismatch: mismatch})
	if err != nil {
		t.Fatal(err)
	}
	return startPARLoginBody(t, handler, string(body))
}

func startPARLoginBody(t *testing.T, handler *Handler, body string) (*httptest.ResponseRecorder, *http.Cookie) {
	t.Helper()
	bootstrap := httptest.NewRecorder()
	handler.ServeHTTP(bootstrap, apiRequest(http.MethodGet, "/api/confidential-par/session", "", ""))
	if bootstrap.Code != http.StatusOK {
		t.Fatalf("PAR session bootstrap = %d %s", bootstrap.Code, bootstrap.Body.String())
	}
	var sessionValue sessionResponse
	if err := json.Unmarshal(bootstrap.Body.Bytes(), &sessionValue); err != nil {
		t.Fatal(err)
	}
	cookies := bootstrap.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("bootstrap cookies = %d, want one", len(cookies))
	}
	request := apiRequest(http.MethodPost, "/api/confidential-par/login", cookies[0].Value, sessionValue.CSRFToken)
	request.Body = io.NopCloser(strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response, cookies[0]
}
