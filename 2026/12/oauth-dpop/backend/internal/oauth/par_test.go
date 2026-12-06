package oauth

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"oauth-dpop/internal/dpop"
)

func TestPARBodyBindingHeaderBindingAndCombinedBinding(t *testing.T) {
	for _, mode := range []PARBindingMode{PARBindingBody, PARBindingHeader, PARBindingBoth} {
		t.Run(string(mode), func(t *testing.T) {
			key, err := dpop.GenerateKeyPair()
			if err != nil {
				t.Fatal(err)
			}
			var server *httptest.Server
			server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodPost || r.URL.Path != "/par" {
					t.Errorf("request = %s %s", r.Method, r.URL.Path)
				}
				username, password, ok := r.BasicAuth()
				if !ok || username != "par-client" || password != "par-secret" {
					t.Errorf("Basic credentials = %q/%q, ok = %t", username, password, ok)
				}
				if err := r.ParseForm(); err != nil {
					t.Errorf("ParseForm() error = %v", err)
				}
				for name, want := range map[string]string{
					"response_type":         "code",
					"client_id":             "par-client",
					"redirect_uri":          "http://localhost:8081/callback",
					"scope":                 "openid profile email",
					"state":                 "state-value",
					"nonce":                 "nonce-value",
					"code_challenge":        "challenge-value",
					"code_challenge_method": "S256",
				} {
					if got := r.Form.Get(name); got != want {
						t.Errorf("form[%q] = %q, want %q", name, got, want)
					}
				}
				wantBodyBinding := mode == PARBindingBody || mode == PARBindingBoth
				if got := r.Form.Get("dpop_jkt"); wantBodyBinding && got != key.Thumbprint() {
					t.Errorf("dpop_jkt = %q, want %q", got, key.Thumbprint())
				} else if !wantBodyBinding && got != "" {
					t.Errorf("unexpected dpop_jkt %q", got)
				}
				proof := r.Header.Get("DPoP")
				wantHeaderBinding := mode == PARBindingHeader || mode == PARBindingBoth
				if !wantHeaderBinding && proof != "" {
					t.Error("unexpected DPoP header")
				}
				if wantHeaderBinding {
					validated, err := dpop.ValidateProof(proof, dpop.ValidationContext{Method: http.MethodPost, TargetURI: server.URL + "/par"})
					if err != nil || validated.Thumbprint != key.Thumbprint() {
						t.Errorf("PAR Proof = %v, err = %v", validated, err)
					}
				}
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(PARResponse{RequestURI: "urn:ietf:params:oauth:request_uri:opaque", ExpiresIn: 90})
			}))
			defer server.Close()

			var bodyKey, proofKey *dpop.KeyPair
			switch mode {
			case PARBindingBody:
				bodyKey = key
			case PARBindingHeader:
				proofKey = key
			case PARBindingBoth:
				bodyKey, proofKey = key, key
			}
			result, err := PushAuthorizationRequestDPoP(
				context.Background(), server.Client(), server.URL+"/par", "par-client", "par-secret",
				"http://localhost:8081/callback", "state-value", "nonce-value", "challenge-value", mode, bodyKey, proofKey,
			)
			if err != nil {
				t.Fatalf("PushAuthorizationRequestDPoP() error = %v", err)
			}
			if result.RequestURI != "urn:ietf:params:oauth:request_uri:opaque" || result.ExpiresIn != 90 {
				t.Fatalf("unexpected PAR response: %+v", result)
			}
		})
	}
}

func TestPARBindingMismatchIsRejectedBeforeNetwork(t *testing.T) {
	bodyKey, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	proofKey, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	requestCount := 0
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		requestCount++
	}))
	defer server.Close()

	_, err = PushAuthorizationRequestDPoP(
		context.Background(), server.Client(), server.URL, "par-client", "par-secret",
		"http://localhost:8081/callback", "state", "nonce", "challenge", PARBindingBoth, bodyKey, proofKey,
	)
	if !errors.Is(err, ErrPARBindingMismatch) {
		t.Fatalf("error = %v, want ErrPARBindingMismatch", err)
	}
	if requestCount != 0 {
		t.Fatalf("mismatched request reached PAR endpoint %d times", requestCount)
	}
}

func TestPARBindingModeValidation(t *testing.T) {
	key, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	_, err = PushAuthorizationRequestDPoP(
		context.Background(), nil, "http://issuer.example/par", "client", "secret",
		"http://localhost/callback", "state", "nonce", "challenge", PARBindingBody, nil, key,
	)
	if !errors.Is(err, ErrInvalidPARBindingMode) {
		t.Fatalf("error = %v, want ErrInvalidPARBindingMode", err)
	}
	_, err = PushAuthorizationRequestDPoP(
		context.Background(), nil, "http://issuer.example/par", "client", "secret",
		"http://localhost/callback", "state", "nonce", "challenge", PARBindingMode("unknown"), nil, nil,
	)
	if !errors.Is(err, ErrInvalidPARBindingMode) {
		t.Fatalf("unknown mode error = %v, want ErrInvalidPARBindingMode", err)
	}
}
