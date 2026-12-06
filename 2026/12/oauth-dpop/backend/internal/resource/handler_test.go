package resource

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/lestrrat-go/jwx/v3/jws"
	"github.com/lestrrat-go/jwx/v3/jwt"
	"oauth-dpop/internal/dpop"
	"oauth-dpop/internal/store"
)

const (
	resourceIssuer   = "http://issuer.example/realms/myrealm"
	resourceAudience = "dpop-api"
)

func TestResourceServerAcceptsValidProofAfterNonceChallenge(t *testing.T) {
	handler, keyPair := newTestHandler(t, true)
	accessToken := newAccessToken(t, handler.Keys, keyPair.Thumbprint(), resourceIssuer, resourceAudience, time.Now().Add(time.Minute))
	firstProof := newRequestProof(t, keyPair, accessToken, "")
	challenge := performRequest(handler, accessToken, firstProof)
	if challenge.Code != http.StatusUnauthorized {
		t.Fatalf("challenge status = %d, want 401", challenge.Code)
	}
	if !strings.Contains(challenge.Header().Get("WWW-Authenticate"), `error="use_dpop_nonce"`) {
		t.Fatalf("challenge WWW-Authenticate = %q", challenge.Header().Get("WWW-Authenticate"))
	}
	nonce := challenge.Header().Get("DPoP-Nonce")
	if nonce == "" {
		t.Fatal("initial nonce challenge did not include DPoP-Nonce")
	}
	retryProof := newRequestProof(t, keyPair, accessToken, nonce)
	response := performRequest(handler, accessToken, retryProof)
	if response.Code != http.StatusOK {
		t.Fatalf("resource status = %d, body %s", response.Code, response.Body.String())
	}
	var body map[string]string
	if err := json.Unmarshal(response.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if body["sub"] != "alice" || body["audience"] != resourceAudience {
		t.Fatalf("unexpected resource response: %+v", body)
	}
	rotatedNonce := response.Header().Get("DPoP-Nonce")
	if rotatedNonce == "" || rotatedNonce == nonce {
		t.Fatalf("successful request did not rotate nonce: %q -> %q", nonce, rotatedNonce)
	}
}

func TestNonceChallengeConsumesTheOriginalProof(t *testing.T) {
	handler, keyPair := newTestHandler(t, true)
	accessToken := newAccessToken(t, handler.Keys, keyPair.Thumbprint(), resourceIssuer, resourceAudience, time.Now().Add(time.Minute))
	proof := newRequestProof(t, keyPair, accessToken, "")
	first := performRequest(handler, accessToken, proof)
	if first.Code != http.StatusUnauthorized {
		t.Fatalf("first status = %d", first.Code)
	}
	second := performRequest(handler, accessToken, proof)
	if second.Code != http.StatusUnauthorized || !strings.Contains(second.Header().Get("WWW-Authenticate"), "invalid_dpop_proof") {
		t.Fatalf("reused challenge proof status/header = %d/%q", second.Code, second.Header().Get("WWW-Authenticate"))
	}
}

func TestReplayRejectsReusedProof(t *testing.T) {
	handler, keyPair := newTestHandler(t, false)
	accessToken := newAccessToken(t, handler.Keys, keyPair.Thumbprint(), resourceIssuer, resourceAudience, time.Now().Add(time.Minute))
	proof := newRequestProof(t, keyPair, accessToken, "")
	first := performRequest(handler, accessToken, proof)
	if first.Code != http.StatusOK {
		t.Fatalf("first request status = %d", first.Code)
	}
	second := performRequest(handler, accessToken, proof)
	if second.Code != http.StatusUnauthorized || !strings.Contains(second.Header().Get("WWW-Authenticate"), "invalid_dpop_proof") {
		t.Fatalf("replay status/header = %d/%q", second.Code, second.Header().Get("WWW-Authenticate"))
	}
}

func TestNonceChallengeRejectsStaleNonce(t *testing.T) {
	handler, keyPair := newTestHandler(t, true)
	handler.Nonces.SetNonce(keyPair.Thumbprint(), "current-nonce", NonceTTL)
	accessToken := newAccessToken(t, handler.Keys, keyPair.Thumbprint(), resourceIssuer, resourceAudience, time.Now().Add(time.Minute))
	proof := newRequestProof(t, keyPair, accessToken, "stale-nonce")
	response := performRequest(handler, accessToken, proof)
	if response.Code != http.StatusUnauthorized || !strings.Contains(response.Header().Get("WWW-Authenticate"), `error="use_dpop_nonce"`) {
		t.Fatalf("stale nonce response = %d/%q", response.Code, response.Header().Get("WWW-Authenticate"))
	}
	if response.Header().Get("DPoP-Nonce") == "current-nonce" {
		t.Fatal("stale nonce challenge did not issue a new nonce")
	}
}

func TestResourceRejectsBearerBoundTokenAndDuplicateProofHeader(t *testing.T) {
	handler, keyPair := newTestHandler(t, false)
	accessToken := newAccessToken(t, handler.Keys, keyPair.Thumbprint(), resourceIssuer, resourceAudience, time.Now().Add(time.Minute))
	request := httptest.NewRequest(http.MethodGet, "http://resource.example/users/me", nil)
	request.Header.Set("Authorization", "Bearer "+accessToken)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("Bearer status = %d", response.Code)
	}

	proof := newRequestProof(t, keyPair, accessToken, "")
	request = httptest.NewRequest(http.MethodGet, "http://resource.example/users/me", nil)
	request.Header.Set("Authorization", "DPoP "+accessToken)
	request.Header.Add("Authorization", "DPoP "+accessToken)
	request.Header.Set("DPoP", proof)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("duplicate Authorization header status = %d", response.Code)
	}

	request = httptest.NewRequest(http.MethodGet, "http://resource.example/users/me", nil)
	request.Header.Set("Authorization", "DPoP "+accessToken)
	request.Header.Add("DPoP", proof)
	request.Header.Add("DPoP", proof)
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("duplicate Proof header status = %d", response.Code)
	}
}

func TestResourceServerRejectsInvalidTokenConstraintsAndKeyBinding(t *testing.T) {
	tests := []struct {
		name       string
		issuer     string
		audience   string
		thumbprint string
		expires    time.Time
	}{
		{name: "wrong issuer", issuer: "http://other.example", audience: resourceAudience, expires: time.Now().Add(time.Minute)},
		{name: "wrong audience", issuer: resourceIssuer, audience: "other-api", expires: time.Now().Add(time.Minute)},
		{name: "expired", issuer: resourceIssuer, audience: resourceAudience, expires: time.Now().Add(-time.Minute)},
		{name: "wrong DPoP key", issuer: resourceIssuer, audience: resourceAudience, thumbprint: "different-thumbprint", expires: time.Now().Add(time.Minute)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			handler, keyPair := newTestHandler(t, false)
			thumbprint := test.thumbprint
			if thumbprint == "" {
				thumbprint = keyPair.Thumbprint()
			}
			accessToken := newAccessToken(t, handler.Keys, thumbprint, test.issuer, test.audience, test.expires)
			proof := newRequestProof(t, keyPair, accessToken, "")
			response := performRequest(handler, accessToken, proof)
			if response.Code != http.StatusUnauthorized {
				t.Fatalf("invalid token status = %d", response.Code)
			}
		})
	}
}

func TestResourceCORS(t *testing.T) {
	handler, _ := newTestHandler(t, false)
	request := httptest.NewRequest(http.MethodOptions, "http://resource.example/users/me", nil)
	request.Header.Set("Origin", "http://localhost:5173")
	request.Header.Set("Access-Control-Request-Method", "GET")
	request.Header.Set("Access-Control-Request-Headers", "authorization,dpop")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("preflight status = %d", response.Code)
	}
	if response.Header().Get("Access-Control-Allow-Origin") != "http://localhost:5173" || response.Header().Get("Vary") != "Origin" {
		t.Fatalf("CORS headers = %+v", response.Header())
	}
	for _, value := range []string{"Authorization", "DPoP", "Content-Type", "X-CSRF-Token"} {
		if !strings.Contains(response.Header().Get("Access-Control-Allow-Headers"), value) {
			t.Errorf("allowed headers do not include %s", value)
		}
	}
	if !strings.Contains(response.Header().Get("Access-Control-Expose-Headers"), "DPoP-Nonce") || !strings.Contains(response.Header().Get("Access-Control-Expose-Headers"), "WWW-Authenticate") {
		t.Errorf("exposed headers = %q", response.Header().Get("Access-Control-Expose-Headers"))
	}

	unauthorized := httptest.NewRequest(http.MethodGet, "http://resource.example/users/me", nil)
	unauthorized.Header.Set("Origin", "http://localhost:5173")
	unauthorizedResponse := httptest.NewRecorder()
	handler.ServeHTTP(unauthorizedResponse, unauthorized)
	if unauthorizedResponse.Code != http.StatusUnauthorized || unauthorizedResponse.Header().Get("Access-Control-Allow-Origin") != "http://localhost:5173" {
		t.Fatalf("401 missing CORS headers: status %d, headers %+v", unauthorizedResponse.Code, unauthorizedResponse.Header())
	}

	forbidden := httptest.NewRequest(http.MethodOptions, "http://resource.example/users/me", nil)
	forbidden.Header.Set("Origin", "https://untrusted.example")
	forbiddenResponse := httptest.NewRecorder()
	handler.ServeHTTP(forbiddenResponse, forbidden)
	if forbiddenResponse.Code != http.StatusForbidden || forbiddenResponse.Header().Get("Vary") != "Origin" || forbiddenResponse.Header().Get("Access-Control-Allow-Methods") == "" || forbiddenResponse.Header().Get("Access-Control-Allow-Headers") == "" || forbiddenResponse.Header().Get("Access-Control-Expose-Headers") == "" {
		t.Fatalf("untrusted preflight = %d, headers %+v", forbiddenResponse.Code, forbiddenResponse.Header())
	}

	duplicateOrigin := httptest.NewRequest(http.MethodOptions, "http://resource.example/users/me", nil)
	duplicateOrigin.Header.Add("Origin", "http://localhost:5173")
	duplicateOrigin.Header.Add("Origin", "https://untrusted.example")
	duplicateOriginResponse := httptest.NewRecorder()
	handler.ServeHTTP(duplicateOriginResponse, duplicateOrigin)
	if duplicateOriginResponse.Code != http.StatusForbidden || duplicateOriginResponse.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("duplicate Origin was accepted: status %d, headers %+v", duplicateOriginResponse.Code, duplicateOriginResponse.Header())
	}
}

func TestRejectHookReportsOnlyFixedCategories(t *testing.T) {
	handler, _ := newTestHandler(t, false)
	var category string
	handler.OnReject = func(value string) { category = value }
	request := httptest.NewRequest(http.MethodGet, "http://resource.example/users/me", nil)
	request.Header.Set("Authorization", "Bearer secret-token-value")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if category != "authorization_scheme" {
		t.Fatalf("reject category = %q", category)
	}
	if strings.Contains(response.Body.String(), "secret-token-value") {
		t.Fatal("HTTP error disclosed the submitted token")
	}
}

func newTestHandler(t *testing.T, nonceEnabled bool) (*Handler, *dpop.KeyPair) {
	t.Helper()
	keyPair, err := dpop.GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	signingKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	key, err := jwk.Import(&signingKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	if err := key.Set(jwk.KeyIDKey, "resource-test-key"); err != nil {
		t.Fatal(err)
	}
	if err := key.Set(jwk.AlgorithmKey, jwa.RS256()); err != nil {
		t.Fatal(err)
	}
	keys := jwk.NewSet()
	if err := keys.AddKey(key); err != nil {
		t.Fatal(err)
	}
	testSigningKeys.Store(key, signingKey)
	return &Handler{
		Issuer: resourceIssuer, Audience: resourceAudience, Keys: keys,
		NonceEnabled: nonceEnabled, Nonces: store.NewMemoryNonceStore(), Replays: store.NewMemoryReplayStore(),
	}, keyPair
}

func newAccessToken(t *testing.T, keys jwk.Set, thumbprint, issuer, audience string, expires time.Time) string {
	t.Helper()
	key, ok := keys.Key(0)
	if !ok {
		t.Fatal("missing signing key")
	}
	signer, ok := testSigningKeys.Load(key)
	if !ok {
		t.Fatal("missing test signing key")
	}
	signingKey, ok := signer.(*rsa.PrivateKey)
	if !ok {
		t.Fatal("test signing key has an unexpected type")
	}
	token, err := jwt.NewBuilder().
		Issuer(issuer).
		Subject("alice").
		Audience([]string{audience}).
		IssuedAt(time.Now()).
		Expiration(expires).
		Claim("cnf", map[string]string{"jkt": thumbprint}).
		Build()
	if err != nil {
		t.Fatal(err)
	}
	headers := jws.NewHeaders()
	if err := headers.Set(jws.KeyIDKey, "resource-test-key"); err != nil {
		t.Fatal(err)
	}
	signed, err := jwt.Sign(token, jwt.WithKey(jwa.RS256(), signingKey, jws.WithProtectedHeaders(headers)))
	if err != nil {
		t.Fatal(err)
	}
	return string(signed)
}

var testSigningKeys sync.Map

func performRequest(handler http.Handler, accessToken, proof string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodGet, "http://resource.example/users/me?ignored=query", nil)
	request.Header.Set("Authorization", "DPoP "+accessToken)
	request.Header.Set("DPoP", proof)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func newRequestProof(t *testing.T, keyPair *dpop.KeyPair, accessToken, nonce string) string {
	t.Helper()
	proof, err := keyPair.CreateProof(dpop.ProofRequest{
		Method: "GET", TargetURI: "http://resource.example/users/me?ignored=query",
		AccessToken: accessToken, Nonce: nonce,
	})
	if err != nil {
		t.Fatal(err)
	}
	return proof
}
