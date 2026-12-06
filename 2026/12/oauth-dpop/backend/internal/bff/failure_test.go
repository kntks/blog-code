package bff

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/lestrrat-go/jwx/v3/jws"
	"github.com/lestrrat-go/jwx/v3/jwt"
	"oauth-dpop/internal/config"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/resource"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/store"
)

func TestFailureLabAgainstRealResourceValidation(t *testing.T) {
	privateKey, jwksBody := makeTestSigningKeys(t)
	keys, err := jwk.Parse(jwksBody)
	if err != nil {
		t.Fatal(err)
	}
	resourceHandler := &resource.Handler{Issuer: "http://issuer.example/realms/test", Audience: "dpop-api", Keys: keys, NonceEnabled: true, Nonces: store.NewMemoryNonceStore(), Replays: store.NewMemoryReplayStore()}
	server := httptest.NewServer(resource.NewMux(resourceHandler))
	defer server.Close()
	for _, profile := range []config.ClientProfile{config.ProfileConfidential, config.ProfileConfidentialPAR} {
		for _, c := range []dpop.FailureCase{dpop.WrongKey, dpop.ReusedProof, dpop.WrongHTM, dpop.WrongHTU, dpop.WrongATH, dpop.StaleIAT, dpop.TokenAsBearer, dpop.MissingNonce, dpop.StaleNonce, dpop.NonceRetry} {
			t.Run(string(profile)+"/"+string(c), func(t *testing.T) {
				sessions := store.NewMemorySessionStore()
				handler := testHandler(t, sessions, server.Client())
				cookie, info := seedAuthenticatedSession(t, handler, sessions)
				current, err := sessions.Get(cookie.Value)
				if err != nil {
					t.Fatal(err)
				}
				token, err := jwt.NewBuilder().Issuer(resourceHandler.Issuer).Subject("test-user").Audience([]string{"dpop-api"}).IssuedAt(time.Now()).Expiration(time.Now().Add(time.Minute)).Claim("cnf", map[string]string{"jkt": current.DPoPKey.Thumbprint()}).Build()
				if err != nil {
					t.Fatal(err)
				}
				headers := jws.NewHeaders()
				if err := headers.Set(jws.KeyIDKey, "bff-test-key"); err != nil {
					t.Fatal(err)
				}
				signed, err := jwt.Sign(token, jwt.WithKey(jwa.RS256(), privateKey, jws.WithProtectedHeaders(headers)))
				if err != nil {
					t.Fatal(err)
				}
				if err := sessions.Update(cookie.Value, func(value *session.Session) error {
					value.AccessToken = string(signed)
					value.ResourceNonce = "preserved-cache"
					return nil
				}); err != nil {
					t.Fatal(err)
				}
				handler.config.Profile, handler.apiPrefix = profile, "/api/"+string(profile)
				handler.config.ResourceServerURL = server.URL + "/users/me"
				request := apiRequest(http.MethodPost, handler.apiPrefix+"/resource", cookie.Value, info.CSRFToken)
				request.Body = io.NopCloser(strings.NewReader(`{"failureCase":"` + string(c) + `"}`))
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				if response.Code != 200 {
					t.Fatalf("lab = %d %s", response.Code, response.Body.String())
				}
				var result failureResult
				if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
					t.Fatal(err)
				}
				spec, _ := c.Spec()
				if !result.Matched || len(result.Responses) != len(spec.Statuses) || len(result.Traces) != len(spec.Statuses) {
					t.Fatalf("lab outcome = %+v", result)
				}
				for i, observed := range result.Responses {
					if observed.Status != spec.Statuses[i] || observed.Error != spec.Errors[i] {
						t.Fatalf("unexpected response: %+v", observed)
					}
					if result.Traces[i].Request["inspectionSource"] != "local lab inspection, not remote server diagnostics" || result.Traces[i].ValidationResult.Reason == "" {
						t.Fatal("missing safe inspection")
					}
				}
				if c == dpop.WrongKey && result.Traces[0].JWKThumbprint == result.Traces[0].ConfirmationJKT {
					t.Fatal("wrong key displayed as matching")
				}
				if c == dpop.WrongATH && result.Traces[0].ATH == result.Traces[0].Request["expectedAth"] {
					t.Fatal("wrong ath displayed as matching")
				}
				if c == dpop.ReusedProof && result.Traces[0].JWT.Payload["jti"] != result.Traces[1].JWT.Payload["jti"] {
					t.Fatal("replay did not reuse Proof")
				}
				if c == dpop.NonceRetry || c == dpop.StaleNonce {
					if result.Traces[0].JWT.Payload["jti"] == result.Traces[1].JWT.Payload["jti"] {
						t.Fatal("nonce retry reused Proof")
					}
				}
				for _, forbidden := range []string{string(signed), "refresh-secret", testClientSecret, "preserved-cache", "BEGIN PRIVATE KEY"} {
					if strings.Contains(response.Body.String(), forbidden) {
						t.Fatalf("lab leaked %q", forbidden)
					}
				}
				current, err = sessions.Get(cookie.Value)
				if err != nil || current.ResourceNonce != "preserved-cache" || !resourceHandler.NonceEnabled {
					t.Fatal("lab changed normal session/policy")
				}
			})
		}
	}
}

func TestFailureLabRejectsUnknownInputAndPreservesSecurityBoundary(t *testing.T) {
	calls := 0
	client := &http.Client{Transport: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("private-upstream-details"))}, nil
	})}
	sessions := store.NewMemorySessionStore()
	handler := testHandler(t, sessions, client)
	cookie, info := seedAuthenticatedSession(t, handler, sessions)
	for _, body := range []string{`{"failureCase":"arbitrary"}`, `{"failureCase":"wrong-key","proof":"user-proof"}`, `{"failureCase":"wrong-key","endpoint":"https://other.example"}`} {
		request := apiRequest(http.MethodPost, "/api/confidential/resource", cookie.Value, info.CSRFToken)
		request.Body = io.NopCloser(strings.NewReader(body))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != 400 || calls != 0 {
			t.Fatal("unapproved lab input reached provider")
		}
	}
	for _, csrf := range []string{"", "wrong-csrf"} {
		request := apiRequest(http.MethodPost, "/api/confidential/resource", cookie.Value, csrf)
		request.Body = io.NopCloser(strings.NewReader(`{"failureCase":"wrong-key"}`))
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != 403 || calls != 0 {
			t.Fatal("lab bypassed CSRF")
		}
	}
	request := apiRequest(http.MethodPost, "/api/confidential/resource", cookie.Value, info.CSRFToken)
	request.Header.Set("Origin", "https://other.example")
	request.Body = io.NopCloser(strings.NewReader(`{"failureCase":"wrong-key"}`))
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != 403 || calls != 0 {
		t.Fatal("lab bypassed Origin")
	}
	request = apiRequest(http.MethodPost, "/api/confidential/resource", cookie.Value, info.CSRFToken)
	request.Body = io.NopCloser(strings.NewReader(`{"failureCase":"wrong-key"}`))
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	var result failureResult
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if result.Matched || len(result.Responses) != 1 || result.Responses[0].Status != 200 || strings.Contains(response.Body.String(), "private-upstream-details") {
		t.Fatal("unexpected upstream success was reported as expected or leaked")
	}
}
