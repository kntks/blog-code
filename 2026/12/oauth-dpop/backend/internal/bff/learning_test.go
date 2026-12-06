package bff

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"oauth-dpop/internal/config"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/session"
	"oauth-dpop/internal/store"
)

func TestLearningResourceSelectionAndSanitizedTraceResponse(t *testing.T) {
	for _, profile := range []config.ClientProfile{config.ProfileConfidential, config.ProfileConfidentialPAR} {
		t.Run(string(profile), func(t *testing.T) {
			calls := 0
			client := &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				calls++
				if r.URL.String() != "http://localhost:8082/users/me-without-nonce" {
					t.Fatalf("learning endpoint = %s", r.URL)
				}
				proof, err := dpop.ValidateProof(r.Header.Get("DPoP"), dpop.ValidationContext{Method: http.MethodGet, TargetURI: r.URL.String(), AccessToken: "access-secret"})
				if err != nil || proof.Claims.Nonce != "" {
					t.Fatalf("learning proof = %+v, error=%v", proof, err)
				}
				return &http.Response{StatusCode: 200, Header: http.Header{}, Body: io.NopCloser(strings.NewReader(`{"resource":"dpop-api","access_token":"upstream-secret"}`))}, nil
			})}
			sessions := store.NewMemorySessionStore()
			handler := testHandler(t, sessions, client)
			cookie, info := seedAuthenticatedSession(t, handler, sessions)
			handler.config.Profile = profile
			handler.apiPrefix = "/api/" + string(profile)
			_ = sessions.Update(cookie.Value, func(value *session.Session) error { value.ResourceNonce = "normal-nonce"; return nil })
			request := apiRequest(http.MethodPost, handler.apiPrefix+"/resource", cookie.Value, info.CSRFToken)
			request.Body = io.NopCloser(strings.NewReader(`{"nonceEnabled":false}`))
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != 200 || calls != 1 {
				t.Fatalf("resource = %d %s", response.Code, response.Body.String())
			}
			if strings.Contains(response.Body.String(), "access-secret") || strings.Contains(response.Body.String(), "upstream-secret") {
				t.Fatal("resource response leaked a token")
			}
			var result resourceResponse
			if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if len(result.Traces) != 1 || result.Traces[0].Scenario != string(profile) || result.Traces[0].ATH == "" || result.Traces[0].Request["nonceEnabled"] != false {
				t.Fatalf("learning trace = %+v", result.Traces)
			}
			stored, err := sessions.Get(cookie.Value)
			if err != nil || stored.ResourceNonce != "normal-nonce" {
				t.Fatal("learning selection changed the normal nonce")
			}
			for _, body := range []string{`{"endpoint":"http://untrusted.example"}`, `{"nonceEnabled":"false"}`, `{} {}`} {
				invalid := apiRequest(http.MethodPost, handler.apiPrefix+"/resource", cookie.Value, info.CSRFToken)
				invalid.Body = io.NopCloser(strings.NewReader(body))
				response = httptest.NewRecorder()
				handler.ServeHTTP(response, invalid)
				if response.Code != 400 || calls != 1 {
					t.Fatal("invalid resource selection reached upstream")
				}
			}
		})
	}
}
