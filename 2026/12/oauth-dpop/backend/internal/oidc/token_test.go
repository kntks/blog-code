package oidc

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwk"
)

const (
	testIssuer   = "https://issuer.example/realms/myrealm"
	testClientID = "test-client"
	testNonce    = "expected-nonce"
	testKeyID    = "test-signing-key"
)

func TestVerifyIDToken(t *testing.T) {
	privateKey, keys := makeSigningKey(t)
	now := time.Now()

	tests := []struct {
		name          string
		issuer        string
		audience      string
		nonce         string
		expectedNonce string
		missingExpiry bool
		wantErr       bool
	}{
		{name: "valid token", issuer: testIssuer, audience: testClientID, nonce: testNonce, expectedNonce: testNonce},
		{name: "nonce mismatch", issuer: testIssuer, audience: testClientID, nonce: "other-nonce", expectedNonce: testNonce, wantErr: true},
		{name: "issuer mismatch", issuer: "https://other.example", audience: testClientID, nonce: testNonce, expectedNonce: testNonce, wantErr: true},
		{name: "audience mismatch", issuer: testIssuer, audience: "other-client", nonce: testNonce, expectedNonce: testNonce, wantErr: true},
		{name: "expired", issuer: testIssuer, audience: testClientID, nonce: testNonce, expectedNonce: testNonce, wantErr: true},
		{name: "missing expiration", issuer: testIssuer, audience: testClientID, nonce: testNonce, expectedNonce: testNonce, missingExpiry: true, wantErr: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			expiresAt := now.Add(time.Minute).Unix()
			if test.name == "expired" {
				expiresAt = now.Add(-time.Minute).Unix()
			}
			raw := signTestJWT(t, privateKey, map[string]any{
				"iss":   test.issuer,
				"sub":   "user-123",
				"aud":   test.audience,
				"iat":   now.Unix(),
				"exp":   expiresAt,
				"nonce": test.nonce,
			}, test.missingExpiry)

			token, err := VerifyIDToken(raw, keys, testClientID, testIssuer, test.expectedNonce)
			if test.wantErr {
				if err == nil {
					t.Fatal("expected token verification to fail")
				}
				return
			}
			if err != nil {
				t.Fatalf("VerifyIDToken() error = %v", err)
			}
			var subject string
			if err := token.Get("sub", &subject); err != nil {
				t.Fatalf("Get(sub) error = %v", err)
			}
			if subject != "user-123" {
				t.Fatalf("sub = %q", subject)
			}
		})
	}
}

func TestVerifyAccessToken(t *testing.T) {
	privateKey, keys := makeSigningKey(t)
	now := time.Now()
	raw := signTestJWT(t, privateKey, map[string]any{
		"iss": "https://issuer.example/realms/myrealm",
		"sub": "user-123",
		"aud": "some-resource",
		"iat": now.Unix(),
		"exp": now.Add(time.Minute).Unix(),
	}, false)

	token, err := VerifyAccessToken(raw, keys)
	if err != nil {
		t.Fatalf("VerifyAccessToken() error = %v", err)
	}
	if subject, ok := token.Subject(); !ok || subject != "user-123" {
		t.Fatalf("Subject() = %q, present = %t", subject, ok)
	}

	expired := signTestJWT(t, privateKey, map[string]any{
		"sub": "user-123",
		"exp": now.Add(-time.Minute).Unix(),
	}, false)
	if _, err := VerifyAccessToken(expired, keys); err == nil {
		t.Fatal("expected expired access token to be rejected")
	}
}

func TestFetchJWKS(t *testing.T) {
	privateKey, _ := makeSigningKey(t)
	body := makeJWKS(t, &privateKey.PublicKey)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	defer server.Close()

	keys, err := FetchJWKS(t.Context(), server.Client(), server.URL)
	if err != nil {
		t.Fatalf("FetchJWKS() error = %v", err)
	}
	if keys.Len() != 1 {
		t.Fatalf("JWKS key count = %d, want 1", keys.Len())
	}
}

func makeSigningKey(t *testing.T) (*rsa.PrivateKey, jwk.Set) {
	t.Helper()
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("rsa.GenerateKey() error = %v", err)
	}
	keys, err := jwk.Parse(makeJWKS(t, &privateKey.PublicKey))
	if err != nil {
		t.Fatalf("jwk.Parse() error = %v", err)
	}
	return privateKey, keys
}

func makeJWKS(t *testing.T, publicKey *rsa.PublicKey) []byte {
	t.Helper()
	exponent := big.NewInt(int64(publicKey.E)).Bytes()
	value := map[string]any{
		"keys": []map[string]string{{
			"kty": "RSA",
			"use": "sig",
			"kid": testKeyID,
			"alg": "RS256",
			"n":   base64.RawURLEncoding.EncodeToString(publicKey.N.Bytes()),
			"e":   base64.RawURLEncoding.EncodeToString(exponent),
		}},
	}
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("json.Marshal(JWKS) error = %v", err)
	}
	return data
}

func signTestJWT(t *testing.T, privateKey *rsa.PrivateKey, claims map[string]any, omitExpiry bool) string {
	t.Helper()
	if omitExpiry {
		delete(claims, "exp")
	}
	header, err := json.Marshal(map[string]string{"alg": "RS256", "kid": testKeyID, "typ": "JWT"})
	if err != nil {
		t.Fatalf("json.Marshal(header) error = %v", err)
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("json.Marshal(claims) error = %v", err)
	}
	encoded := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
	digest := sha256.Sum256([]byte(encoded))
	signature, err := rsa.SignPKCS1v15(rand.Reader, privateKey, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("rsa.SignPKCS1v15() error = %v", err)
	}
	return fmt.Sprintf("%s.%s", encoded, base64.RawURLEncoding.EncodeToString(signature))
}
