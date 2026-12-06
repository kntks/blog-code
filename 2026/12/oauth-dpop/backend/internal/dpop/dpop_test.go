package dpop

import (
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/lestrrat-go/jwx/v3/jws"
)

func TestProofCreationAndValidation(t *testing.T) {
	keyPair, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2025, time.January, 2, 3, 4, 5, 0, time.UTC)
	request := ProofRequest{
		Method:      "get",
		TargetURI:   "https://API.Example.test:443/resource?view=full#section",
		AccessToken: "access-token-value",
		Nonce:       "resource-server-nonce",
		IssuedAt:    now,
	}
	proof, err := keyPair.CreateProof(request)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := ValidateProof(proof, ValidationContext{
		Method: "GET", TargetURI: "https://api.example.test/resource?different=query",
		AccessToken: request.AccessToken, Nonce: request.Nonce, Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if verified.Thumbprint != keyPair.Thumbprint() {
		t.Fatalf("thumbprint = %q, want %q", verified.Thumbprint, keyPair.Thumbprint())
	}
	if verified.Claims.HTU != "https://api.example.test/resource" {
		t.Fatalf("htu = %q", verified.Claims.HTU)
	}
	if verified.Claims.ATH != AccessTokenHash(request.AccessToken) {
		t.Fatalf("ath = %q", verified.Claims.ATH)
	}
	if verified.Claims.Nonce != request.Nonce || verified.Claims.IAT != now.Unix() {
		t.Fatalf("unexpected claims: %+v", verified.Claims)
	}
	if verified.Claims.JTI == "" {
		t.Fatal("jti is empty")
	}

	message, err := jws.Parse([]byte(proof), jws.WithCompact())
	if err != nil {
		t.Fatal(err)
	}
	header := message.Signatures()[0].ProtectedHeaders()
	if typ, _ := header.Type(); typ != "dpop+jwt" {
		t.Fatalf("typ = %q", typ)
	}
	if alg, _ := header.Algorithm(); alg != jwa.ES256() {
		t.Fatalf("alg = %q", alg)
	}
	publicJWK, ok := header.JWK()
	if !ok || hasPrivateMaterial(publicJWK) {
		t.Fatal("proof header does not contain a public-only JWK")
	}
}

func TestProofUsesUniqueJTI(t *testing.T) {
	keyPair, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	request := ProofRequest{Method: "GET", TargetURI: "https://example.test/"}
	first, err := keyPair.CreateProof(request)
	if err != nil {
		t.Fatal(err)
	}
	second, err := keyPair.CreateProof(request)
	if err != nil {
		t.Fatal(err)
	}
	firstClaims := decodeClaims(t, first)
	secondClaims := decodeClaims(t, second)
	if firstClaims.JTI == secondClaims.JTI {
		t.Fatal("separate proofs reused a jti")
	}
}

func TestThumbprint(t *testing.T) {
	keyPair, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	publicJWK, err := keyPair.PublicJWK()
	if err != nil {
		t.Fatal(err)
	}
	publicEC, ok := publicJWK.(jwk.ECDSAPublicKey)
	if !ok {
		t.Fatal("public JWK is not an EC key")
	}
	curve, _ := publicEC.Crv()
	x, _ := publicEC.X()
	y, _ := publicEC.Y()
	canonical := fmt.Sprintf(`{"crv":%q,"kty":"EC","x":%q,"y":%q}`, curve.String(), base64.RawURLEncoding.EncodeToString(x), base64.RawURLEncoding.EncodeToString(y))
	hash := sha256.Sum256([]byte(canonical))
	want := base64.RawURLEncoding.EncodeToString(hash[:])
	if keyPair.Thumbprint() != want {
		t.Fatalf("thumbprint = %q, want %q", keyPair.Thumbprint(), want)
	}
}

func TestAccessTokenHash(t *testing.T) {
	token := "header.payload.signature"
	hash := sha256.Sum256([]byte(token))
	want := base64.RawURLEncoding.EncodeToString(hash[:])
	if got := AccessTokenHash(token); got != want {
		t.Fatalf("ath = %q, want %q", got, want)
	}
}

func TestNormalizeHTU(t *testing.T) {
	tests := []struct {
		input string
		want  string
	}{
		{"HTTPS://Example.COM:443/path?q=1#fragment", "https://example.com/path"},
		{"http://EXAMPLE.com:80", "http://example.com/"},
		{"http://[2001:DB8::1]:8080/a?b=c", "http://[2001:db8::1]:8080/a"},
	}
	for _, test := range tests {
		t.Run(test.input, func(t *testing.T) {
			got, err := NormalizeHTU(test.input)
			if err != nil {
				t.Fatal(err)
			}
			if got != test.want {
				t.Fatalf("NormalizeHTU() = %q, want %q", got, test.want)
			}
		})
	}
	for _, invalidURI := range []string{"/relative/path", "ftp://example.test/", "https://user@example.test/"} {
		if _, err := NormalizeHTU(invalidURI); err == nil {
			t.Errorf("NormalizeHTU(%q) succeeded", invalidURI)
		}
	}
}

func TestValidationRejectsRequestAndTimeMismatches(t *testing.T) {
	now := time.Date(2025, time.January, 2, 3, 4, 5, 0, time.UTC)
	keyPair, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	baseRequest := ProofRequest{
		Method: "POST", TargetURI: "https://api.example.test/resource?query=yes",
		AccessToken: "token-1", Nonce: "nonce-1", IssuedAt: now,
	}
	proof, err := keyPair.CreateProof(baseRequest)
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		name    string
		context ValidationContext
	}{
		{"wrong method", ValidationContext{Method: "GET", TargetURI: "https://api.example.test/resource", AccessToken: "token-1", Nonce: "nonce-1", Now: now}},
		{"wrong target", ValidationContext{Method: "POST", TargetURI: "https://api.example.test/other", AccessToken: "token-1", Nonce: "nonce-1", Now: now}},
		{"wrong access token", ValidationContext{Method: "POST", TargetURI: "https://api.example.test/resource", AccessToken: "token-2", Nonce: "nonce-1", Now: now}},
		{"wrong nonce", ValidationContext{Method: "POST", TargetURI: "https://api.example.test/resource", AccessToken: "token-1", Nonce: "nonce-2", Now: now}},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := ValidateProof(proof, test.context); err == nil {
				t.Fatal("ValidateProof() succeeded for mismatched request")
			}
		})
	}
	for _, issuedAt := range []time.Time{now.Add(-maxProofAge - time.Second), now.Add(maxFutureIAT + time.Second)} {
		stale, err := keyPair.CreateProof(ProofRequest{Method: "POST", TargetURI: baseRequest.TargetURI, AccessToken: "token-1", Nonce: "nonce-1", IssuedAt: issuedAt})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := ValidateProof(stale, ValidationContext{Method: "POST", TargetURI: baseRequest.TargetURI, AccessToken: "token-1", Nonce: "nonce-1", Now: now}); err == nil {
			t.Errorf("ValidateProof() accepted iat %s", issuedAt)
		}
	}
}

func TestValidationRejectsMalformedProofs(t *testing.T) {
	keyPair, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2025, time.January, 2, 3, 4, 5, 0, time.UTC)
	request := ProofRequest{Method: "GET", TargetURI: "https://example.test/resource", IssuedAt: now}
	valid, err := keyPair.CreateProof(request)
	if err != nil {
		t.Fatal(err)
	}
	context := ValidationContext{Method: "GET", TargetURI: request.TargetURI, Now: now}
	tests := []struct {
		name  string
		proof string
	}{
		{"truncated", valid[:len(valid)-1]},
		{"bad signature", flipSignature(valid)},
		{"wrong type", signCustomProof(t, keyPair.privateKey, keyPair.publicJWK, "JWT", json.RawMessage(`{"jti":"eA","htm":"GET","htu":"https://example.test/resource","iat":1735787045}`))},
		{"private JWK", signCustomProof(t, keyPair.privateKey, mustImport(t, keyPair.privateKey), "dpop+jwt", json.RawMessage(`{"jti":"eA","htm":"GET","htu":"https://example.test/resource","iat":1735787045}`))},
		{"missing claims", signCustomProof(t, keyPair.privateKey, keyPair.publicJWK, "dpop+jwt", json.RawMessage(`{"jti":"eA","htm":"GET","iat":1735787045}`))},
	}
	wrongAlgorithm := changeAlgorithm(valid, t)
	tests = append(tests, struct {
		name  string
		proof string
	}{"wrong algorithm", wrongAlgorithm})
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if _, err := ValidateProof(test.proof, context); err == nil {
				t.Fatal("ValidateProof() accepted malformed proof")
			}
		})
	}
}

func decodeClaims(t *testing.T, compact string) proofClaims {
	t.Helper()
	parts := strings.Split(compact, ".")
	if len(parts) != 3 {
		t.Fatal("expected compact JWS")
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims proofClaims
	if err := json.Unmarshal(payload, &claims); err != nil {
		t.Fatal(err)
	}
	return claims
}

func signCustomProof(t *testing.T, privateKey *ecdsa.PrivateKey, publicJWK jwk.Key, typ string, payload []byte) string {
	t.Helper()
	headers := jws.NewHeaders()
	if err := headers.Set(jws.TypeKey, typ); err != nil {
		t.Fatal(err)
	}
	if err := headers.Set(jws.JWKKey, publicJWK); err != nil {
		t.Fatal(err)
	}
	serialized, err := jws.Sign(payload, jws.WithKey(jwa.ES256(), privateKey, jws.WithProtectedHeaders(headers)))
	if err != nil {
		t.Fatal(err)
	}
	return string(serialized)
}

func mustImport(t *testing.T, key *ecdsa.PrivateKey) jwk.Key {
	t.Helper()
	imported, err := jwk.Import(key)
	if err != nil {
		t.Fatal(err)
	}
	return imported
}

func flipSignature(compact string) string {
	parts := strings.Split(compact, ".")
	signature, _ := base64.RawURLEncoding.DecodeString(parts[2])
	signature[0] ^= 0xff
	parts[2] = base64.RawURLEncoding.EncodeToString(signature)
	return strings.Join(parts, ".")
}

func changeAlgorithm(compact string, t *testing.T) string {
	t.Helper()
	parts := strings.Split(compact, ".")
	header, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatal(err)
	}
	var values map[string]json.RawMessage
	if err := json.Unmarshal(header, &values); err != nil {
		t.Fatal(err)
	}
	values[jws.AlgorithmKey] = json.RawMessage(`"ES384"`)
	header, err = json.Marshal(values)
	if err != nil {
		t.Fatal(err)
	}
	parts[0] = base64.RawURLEncoding.EncodeToString(header)
	return strings.Join(parts, ".")
}
