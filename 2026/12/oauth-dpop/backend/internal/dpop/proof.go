package dpop

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jws"
)

// ProofRequest describes the HTTP request and optional claims bound into a
// DPoP Proof. IssuedAt is optional and primarily supports deterministic tests.
type ProofRequest struct {
	Method      string
	TargetURI   string
	AccessToken string
	Nonce       string
	IssuedAt    time.Time
}

type proofClaims struct {
	JTI   string `json:"jti"`
	HTM   string `json:"htm"`
	HTU   string `json:"htu"`
	IAT   int64  `json:"iat"`
	ATH   string `json:"ath,omitempty"`
	Nonce string `json:"nonce,omitempty"`
}

// CreateProof signs a compact ES256 DPoP Proof with this key pair.
func (k *KeyPair) CreateProof(request ProofRequest) (string, error) {
	if k == nil || k.privateKey == nil || k.publicJWK == nil {
		return "", fmt.Errorf("DPoP key pair is empty")
	}
	method := strings.ToUpper(strings.TrimSpace(request.Method))
	if method == "" {
		return "", fmt.Errorf("DPoP request method is required")
	}
	htu, err := NormalizeHTU(request.TargetURI)
	if err != nil {
		return "", err
	}
	jtiBytes := make([]byte, 16)
	if _, err := rand.Read(jtiBytes); err != nil {
		return "", fmt.Errorf("generate DPoP jti: %w", err)
	}
	issuedAt := request.IssuedAt
	if issuedAt.IsZero() {
		issuedAt = time.Now()
	}
	claims := proofClaims{
		JTI:   base64.RawURLEncoding.EncodeToString(jtiBytes),
		HTM:   method,
		HTU:   htu,
		IAT:   issuedAt.Unix(),
		Nonce: request.Nonce,
	}
	if request.AccessToken != "" {
		claims.ATH = AccessTokenHash(request.AccessToken)
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("encode DPoP claims: %w", err)
	}
	headers := jws.NewHeaders()
	if err := headers.Set(jws.TypeKey, "dpop+jwt"); err != nil {
		return "", fmt.Errorf("set DPoP typ header: %w", err)
	}
	if err := headers.Set(jws.JWKKey, k.publicJWK); err != nil {
		return "", fmt.Errorf("set DPoP public JWK header: %w", err)
	}
	serialized, err := jws.Sign(
		payload,
		jws.WithKey(jwa.ES256(), k.privateKey, jws.WithProtectedHeaders(headers)),
		jws.WithStrictECDSA(true),
	)
	if err != nil {
		return "", fmt.Errorf("sign DPoP Proof: %w", err)
	}
	return string(serialized), nil
}

// AccessTokenHash returns the RFC 9449 ath value for an access token.
func AccessTokenHash(accessToken string) string {
	hash := sha256.Sum256([]byte(accessToken))
	return base64.RawURLEncoding.EncodeToString(hash[:])
}

// NormalizeHTU returns an absolute HTTP(S) URI without its query or fragment.
// Scheme and host are lowercased, and the default port is removed.
func NormalizeHTU(targetURI string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(targetURI))
	if err != nil {
		return "", fmt.Errorf("parse DPoP target URI: %w", err)
	}
	parsed.Scheme = strings.ToLower(parsed.Scheme)
	if (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.Opaque != "" {
		return "", fmt.Errorf("DPoP target URI must be an absolute HTTP(S) URI")
	}
	if parsed.User != nil {
		return "", fmt.Errorf("DPoP target URI must not contain user information")
	}
	hostname := strings.ToLower(parsed.Hostname())
	port := parsed.Port()
	if (parsed.Scheme == "http" && port == "80") || (parsed.Scheme == "https" && port == "443") {
		port = ""
	}
	if strings.Contains(hostname, ":") {
		hostname = "[" + hostname + "]"
	}
	if port != "" {
		parsed.Host = hostname + ":" + port
	} else {
		parsed.Host = hostname
	}
	if parsed.Path == "" {
		parsed.Path = "/"
	}
	parsed.RawQuery = ""
	parsed.ForceQuery = false
	parsed.Fragment = ""
	parsed.RawFragment = ""
	return parsed.String(), nil
}
