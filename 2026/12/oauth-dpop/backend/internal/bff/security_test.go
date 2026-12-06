package bff

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/store"
)

func bootstrapSession(t *testing.T, handler *Handler) (*http.Cookie, sessionResponse) {
	t.Helper()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, apiRequest(http.MethodGet, "/api/confidential/session", "", ""))
	if response.Code != http.StatusOK {
		t.Fatalf("bootstrap = %d: %s", response.Code, response.Body.String())
	}
	var value sessionResponse
	if err := json.Unmarshal(response.Body.Bytes(), &value); err != nil {
		t.Fatal(err)
	}
	cookies := response.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("cookies = %v", cookies)
	}
	return cookies[0], value
}

func TestConfidentialSessionCookieAndTransactions(t *testing.T) {
	sessions := store.NewMemorySessionStore()
	handler := testHandler(t, sessions, nil)
	now := time.Now()
	handler.now = func() time.Time { return now }
	cookie, info := bootstrapSession(t, handler)
	if !cookie.HttpOnly || cookie.Secure || cookie.SameSite != http.SameSiteLaxMode || cookie.Path != "/" || cookie.MaxAge != 1800 {
		t.Fatalf("cookie policy = %+v", cookie)
	}
	if cookie.Domain != "" || cookie.Value == info.CSRFToken || len(cookie.Value) < 32 {
		t.Fatalf("cookie is not host-only and opaque: %+v", cookie)
	}
	value, err := sessions.Get(cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	if !value.ExpiresAt.Equal(now.Add(session.SessionTTL)) {
		t.Fatalf("session TTL = %v", value.ExpiresAt.Sub(now))
	}
	for range 2 {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, info.CSRFToken))
		if response.Code != http.StatusOK {
			t.Fatalf("login = %d", response.Code)
		}
	}
	value, err = sessions.Get(cookie.Value)
	if err != nil {
		t.Fatal(err)
	}
	if len(value.Transactions) != 2 || value.DPoPKey == nil {
		t.Fatalf("pending state = %+v", value)
	}
	for state, transaction := range value.Transactions {
		if transaction.PKCEVerifier == "" || transaction.Nonce == "" || !transaction.ExpiresAt.Equal(now.Add(session.TransactionTTL)) {
			t.Fatalf("transaction = %+v", transaction)
		}
		// Check the exact expiry boundary even when the store's wall clock has not advanced.
		handler.now = func() time.Time { return now.Add(session.TransactionTTL) }
		response := httptest.NewRecorder()
		request := httptest.NewRequest(http.MethodGet, "/callback?code=unused&state="+state, nil)
		request.AddCookie(cookie)
		handler.ServeHTTP(response, request)
		if response.Header().Get("Location") != allowedOrigin+"/confidential?auth=failed" {
			t.Fatalf("expired callback = %v", response.Header())
		}
	}
}

func TestCSRFAuthorizationAllMutations(t *testing.T) {
	handler := testHandler(t, nil, nil)
	cookie, info := bootstrapSession(t, handler)
	for _, endpoint := range []string{"login", "refresh", "resource", "logout"} {
		for _, variant := range []string{"missing origin", "foreign origin", "origin suffix", "duplicate origin", "missing csrf", "wrong csrf", "duplicate csrf", "missing cookie", "duplicate cookie"} {
			t.Run(endpoint+"/"+variant, func(t *testing.T) {
				request := apiRequest(http.MethodPost, "/api/confidential/"+endpoint, cookie.Value, info.CSRFToken)
				expected := http.StatusForbidden
				switch variant {
				case "missing origin":
					request.Header.Del("Origin")
				case "foreign origin":
					request.Header.Set("Origin", "http://evil.example")
				case "origin suffix":
					request.Header.Set("Origin", allowedOrigin+"/")
				case "duplicate origin":
					request.Header.Add("Origin", allowedOrigin)
				case "missing csrf":
					request.Header.Del(csrfHeader)
				case "wrong csrf":
					request.Header.Set(csrfHeader, "wrong")
				case "duplicate csrf":
					request.Header.Add(csrfHeader, info.CSRFToken)
				case "missing cookie":
					request.Header.Del("Cookie")
					expected = http.StatusUnauthorized
				case "duplicate cookie":
					request.AddCookie(cookie)
					expected = http.StatusUnauthorized
				}
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				if response.Code != expected {
					t.Fatalf("status = %d, want %d: %s", response.Code, expected, response.Body.String())
				}
			})
		}
	}
}

func TestConfidentialCORSIncludesErrorResponses(t *testing.T) {
	handler := testHandler(t, nil, nil)
	for _, method := range []string{http.MethodGet, http.MethodOptions, http.MethodPost} {
		response := httptest.NewRecorder()
		path := "/api/confidential/session"
		if method != http.MethodGet {
			path = "/api/confidential/login"
		}
		handler.ServeHTTP(response, apiRequest(method, path, "", ""))
		headers := response.Header()
		if headers.Get("Access-Control-Allow-Origin") != allowedOrigin || headers.Get("Access-Control-Allow-Credentials") != "true" || headers.Get("Vary") != "Origin" {
			t.Fatalf("credentialed CORS = %v", headers)
		}
		if headers.Get("Access-Control-Allow-Methods") != "GET, POST, OPTIONS" || !strings.Contains(headers.Get("Access-Control-Allow-Headers"), csrfHeader) || headers.Get("Access-Control-Expose-Headers") != "DPoP-Nonce, WWW-Authenticate" {
			t.Fatalf("CORS policy = %v", headers)
		}
		if method == http.MethodPost && response.Code != http.StatusUnauthorized {
			t.Fatalf("missing session = %d", response.Code)
		}
	}
	cookie, _ := bootstrapSession(t, handler)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, "bad"))
	if response.Code != http.StatusForbidden || response.Header().Get("Access-Control-Allow-Origin") != allowedOrigin {
		t.Fatalf("403 CORS = %v", response)
	}
}

func TestNoSecretsInResponse(t *testing.T) {
	sessions := store.NewMemorySessionStore()
	handler := testHandler(t, sessions, nil)
	cookie, _ := bootstrapSession(t, handler)
	key, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	if err := sessions.Update(cookie.Value, func(current *session.Session) error {
		current.AccessToken = "server-access-secret"
		current.RefreshToken = "server-refresh-secret"
		current.DPoPKey = key
		current.Transactions["server-state"] = session.AuthorizationTransaction{Nonce: "server-nonce", PKCEVerifier: "server-verifier", ExpiresAt: time.Now().Add(session.TransactionTTL)}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, apiRequest(http.MethodGet, "/api/confidential/session", cookie.Value, ""))
	for _, secret := range []string{cookie.Value, testClientSecret, "server-access-secret", "server-refresh-secret", "server-verifier", "server-nonce", "server-state", "privateKey", "DPoPKey"} {
		if strings.Contains(response.Body.String(), secret) {
			t.Errorf("response exposed %q", secret)
		}
	}
}

func TestConfidentialSessionExpiredCookieIsReplaced(t *testing.T) {
	sessions := store.NewMemorySessionStore()
	handler := testHandler(t, sessions, nil)
	cookie, info := bootstrapSession(t, handler)
	if err := sessions.Update(cookie.Value, func(current *session.Session) error { current.ExpiresAt = time.Now().Add(-time.Second); return nil }); err != nil {
		t.Fatal(err)
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/login", cookie.Value, info.CSRFToken))
	if response.Code != http.StatusUnauthorized || response.Result().Cookies()[0].MaxAge != -1 {
		t.Fatalf("expired session = %v", response)
	}
	if _, err := sessions.Get(cookie.Value); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("expired store entry = %v", err)
	}
	replacement := httptest.NewRecorder()
	handler.ServeHTTP(replacement, apiRequest(http.MethodGet, "/api/confidential/session", cookie.Value, ""))
	if replacement.Code != http.StatusOK || replacement.Result().Cookies()[0].Value == cookie.Value {
		t.Fatal("expired cookie was reused")
	}
}
