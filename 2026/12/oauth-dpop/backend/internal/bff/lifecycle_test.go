package bff

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/store"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func seedAuthenticatedSession(t *testing.T, handler *Handler, sessions session.Store) (*http.Cookie, sessionResponse) {
	t.Helper()
	cookie, info := bootstrapSession(t, handler)
	key, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	if err := sessions.Update(cookie.Value, func(current *session.Session) error {
		current.AccessToken = "access-secret"
		current.RefreshToken = "refresh-secret"
		current.DPoPKey = key
		current.AccessTokenExpiresAt = time.Now().Add(time.Minute)
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return cookie, info
}

func TestConfidentialNonceRetryUsesFreshProofAndStopsAfterOneRetry(t *testing.T) {
	for _, succeed := range []bool{true, false} {
		t.Run(map[bool]string{true: "success", false: "repeated challenge"}[succeed], func(t *testing.T) {
			var calls int
			var firstJTI string
			client := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
				calls++
				proof, err := dpop.ValidateProof(request.Header.Get("DPoP"), dpop.ValidationContext{Method: http.MethodGet, TargetURI: "http://localhost:8082/users/me", AccessToken: "access-secret"})
				if err != nil {
					t.Fatal(err)
				}
				if calls == 1 {
					firstJTI = proof.Claims.JTI
					if proof.Claims.Nonce != "" {
						t.Fatal("initial nonce was not empty")
					}
				} else if proof.Claims.JTI == firstJTI || proof.Claims.Nonce != "challenge" {
					t.Fatalf("retry did not generate a fresh, nonce-bound Proof: %+v", proof.Claims)
				}
				headers := http.Header{"Www-Authenticate": {`DPoP error="use_dpop_nonce"`}, "Dpop-Nonce": {"challenge"}}
				status, body := http.StatusUnauthorized, "{}"
				if calls == 2 && succeed {
					status, body = http.StatusOK, `{"resource":"dpop-api"}`
					headers.Set("DPoP-Nonce", "rotated")
				}
				return &http.Response{StatusCode: status, Header: headers, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			sessions := store.NewMemorySessionStore()
			handler := testHandler(t, sessions, client)
			cookie, info := seedAuthenticatedSession(t, handler, sessions)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/resource", cookie.Value, info.CSRFToken))
			expected := http.StatusBadGateway
			if succeed {
				expected = http.StatusOK
			}
			if response.Code != expected || calls != 2 {
				t.Fatalf("resource = %d, calls = %d", response.Code, calls)
			}
			value, err := sessions.Get(cookie.Value)
			if err != nil {
				t.Fatal(err)
			}
			if succeed && value.ResourceNonce != "rotated" {
				t.Fatalf("nonce rotation = %q", value.ResourceNonce)
			}
		})
	}
}

func TestConfidentialLogoutInvalidatesBeforeRevocationEvenWhenItFails(t *testing.T) {
	sessions := store.NewMemorySessionStore()
	var id string
	client := &http.Client{Transport: roundTripFunc(func(request *http.Request) (*http.Response, error) {
		if _, err := sessions.Get(id); !errors.Is(err, session.ErrNotFound) {
			t.Fatalf("session still active during revocation: %v", err)
		}
		if request.URL.Path != "/revoke" {
			t.Fatalf("endpoint = %s", request.URL)
		}
		return nil, errors.New("provider offline")
	})}
	handler := testHandler(t, sessions, client)
	handler.discovery.RevocationEndpoint = "http://issuer.example/revoke"
	cookie, info := seedAuthenticatedSession(t, handler, sessions)
	id = cookie.Value
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/logout", id, info.CSRFToken))
	if response.Code != http.StatusOK || response.Result().Cookies()[0].MaxAge != -1 {
		t.Fatalf("logout = %v", response)
	}
	if strings.Contains(response.Body.String(), "refresh-secret") {
		t.Fatal("logout leaked the refresh token")
	}
}

func TestConfidentialLogoutRejectsLateResponses(t *testing.T) {
	for _, endpoint := range []string{"refresh", "resource"} {
		t.Run(endpoint, func(t *testing.T) {
			sessions := store.NewMemorySessionStore()
			var handler *Handler
			var cookie *http.Cookie
			var info sessionResponse
			client := &http.Client{Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				// The upstream request is already in flight when another browser logs out.
				logout := httptest.NewRecorder()
				handler.ServeHTTP(logout, apiRequest(http.MethodPost, "/api/confidential/logout", cookie.Value, info.CSRFToken))
				if logout.Code != http.StatusOK {
					t.Fatalf("logout = %d", logout.Code)
				}
				body := `{"resource":"must-not-be-returned"}`
				if endpoint == "refresh" {
					body = `{"access_token":"late-access-secret","refresh_token":"late-refresh-secret","token_type":"DPoP","expires_in":60}`
				}
				return &http.Response{StatusCode: http.StatusOK, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			handler = testHandler(t, sessions, client)
			cookie, info = seedAuthenticatedSession(t, handler, sessions)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/"+endpoint, cookie.Value, info.CSRFToken))
			if response.Code != http.StatusUnauthorized || strings.Contains(response.Body.String(), "must-not-be-returned") || strings.Contains(response.Body.String(), "late-access-secret") {
				t.Fatalf("late response = %d: %s", response.Code, response.Body.String())
			}
			if _, err := sessions.Get(cookie.Value); !errors.Is(err, session.ErrNotFound) {
				t.Fatalf("late response recreated session: %v", err)
			}
		})
	}
}

func TestConfidentialRefreshDoesNotOverwriteNewerRotation(t *testing.T) {
	sessions := store.NewMemorySessionStore()
	var id string
	client := &http.Client{Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		if err := sessions.Update(id, func(current *session.Session) error {
			current.RefreshToken = "newer-refresh"
			current.AccessToken = "newer-access"
			return nil
		}); err != nil {
			t.Fatal(err)
		}
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"access_token":"stale-access","refresh_token":"stale-refresh","token_type":"DPoP","expires_in":60}`))}, nil
	})}
	handler := testHandler(t, sessions, client)
	cookie, info := seedAuthenticatedSession(t, handler, sessions)
	id = cookie.Value
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/refresh", id, info.CSRFToken))
	value, err := sessions.Get(id)
	if err != nil {
		t.Fatal(err)
	}
	if response.Code != http.StatusUnauthorized || value.RefreshToken != "newer-refresh" || value.AccessToken != "newer-access" {
		t.Fatalf("stale refresh = %d, tokens = %s/%s", response.Code, value.AccessToken, value.RefreshToken)
	}
}

func TestConfidentialRefreshRejectsNonDPoPAndMalformedResponses(t *testing.T) {
	for _, body := range []string{`{"access_token":"secret","token_type":"Bearer","expires_in":60}`, `{"access_token":"secret","token_type":"DPoP","expires_in":0}`, `not json`} {
		t.Run(body, func(t *testing.T) {
			sessions := store.NewMemorySessionStore()
			client := &http.Client{Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body))}, nil
			})}
			handler := testHandler(t, sessions, client)
			cookie, info := seedAuthenticatedSession(t, handler, sessions)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, apiRequest(http.MethodPost, "/api/confidential/refresh", cookie.Value, info.CSRFToken))
			if response.Code != http.StatusBadGateway || response.Body.String() != "{\"error\":\"refresh_failed\"}\n" {
				t.Fatalf("refresh = %d: %s", response.Code, response.Body.String())
			}
			value, err := sessions.Get(cookie.Value)
			if err != nil || value.AccessToken != "access-secret" || value.RefreshToken != "refresh-secret" {
				t.Fatalf("invalid response modified session: %+v, %v", value, err)
			}
		})
	}
}
