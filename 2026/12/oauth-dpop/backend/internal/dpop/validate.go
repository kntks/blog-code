package dpop

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/json"
	"strings"
	"time"

	"github.com/lestrrat-go/jwx/v3/jwa"
	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/lestrrat-go/jwx/v3/jws"
)

const (
	maxProofAge  = 5 * time.Minute
	maxFutureIAT = 60 * time.Second
)

// ValidationContext contains the request information to which a Proof must be
// bound. Set AccessToken when validating a Resource Request; omit it for PAR or
// token endpoint requests.
type ValidationContext struct {
	Method      string
	TargetURI   string
	AccessToken string
	Nonce       string
	Now         time.Time
}

// VerifiedProof contains the validated claims and key binding information.
type VerifiedProof struct {
	Claims     ProofClaims
	Thumbprint string
	PublicKey  *ecdsa.PublicKey
}

// ProofClaims is the validated, normalized set of standard DPoP Proof claims.
type ProofClaims struct {
	JTI   string
	HTM   string
	HTU   string
	IAT   int64
	ATH   string
	Nonce string
}

// ValidateProof parses, verifies, and checks the request binding of a compact
// DPoP Proof.
func ValidateProof(compact string, request ValidationContext) (*VerifiedProof, error) {
	if len(compact) == 0 || len(compact) > 16<<10 || strings.Count(compact, ".") != 2 {
		return nil, invalid("proof must be a bounded compact JWS")
	}
	message, err := jws.Parse([]byte(compact), jws.WithCompact())
	if err != nil {
		return nil, invalid("proof JWS could not be parsed")
	}
	signatures := message.Signatures()
	if len(signatures) != 1 {
		return nil, invalid("proof must contain exactly one signature")
	}
	headers := signatures[0].ProtectedHeaders()
	typ, ok := headers.Type()
	if !ok || typ != "dpop+jwt" {
		return nil, invalid("typ must be dpop+jwt")
	}
	algorithm, ok := headers.Algorithm()
	if !ok || algorithm != jwa.ES256() {
		return nil, invalid("alg must be ES256")
	}
	publicJWK, ok := headers.JWK()
	if !ok || publicJWK == nil {
		return nil, invalid("public jwk header is required")
	}
	if hasPrivateMaterial(publicJWK) {
		return nil, invalid("jwk must not contain private key material")
	}
	var rawPublicKey any
	if err := jwk.Export(publicJWK, &rawPublicKey); err != nil {
		return nil, invalid("public jwk is invalid")
	}
	publicKey, ok := rawPublicKey.(*ecdsa.PublicKey)
	if !ok || publicKey.Curve != elliptic.P256() {
		return nil, invalid("ES256 requires a P-256 public key")
	}
	if _, err := jws.Verify(
		[]byte(compact),
		jws.WithKey(jwa.ES256(), publicJWK),
		jws.WithCompact(),
	); err != nil {
		return nil, invalid("proof signature is invalid")
	}
	var claims proofClaims
	if err := json.Unmarshal(message.Payload(), &claims); err != nil {
		return nil, invalid("proof claims are invalid")
	}
	if claims.JTI == "" || claims.HTM == "" || claims.HTU == "" || claims.IAT == 0 {
		return nil, invalid("jti, htm, htu, and iat are required")
	}
	if _, err := base64.RawURLEncoding.DecodeString(claims.JTI); err != nil {
		return nil, invalid("jti must be base64url encoded")
	}
	method := strings.ToUpper(strings.TrimSpace(request.Method))
	if method == "" || claims.HTM != method {
		return nil, invalid("htm does not match the HTTP method")
	}
	requestHTU, err := NormalizeHTU(request.TargetURI)
	if err != nil {
		return nil, invalid("request target URI is invalid")
	}
	proofHTU, err := NormalizeHTU(claims.HTU)
	if err != nil || proofHTU != claims.HTU || claims.HTU != requestHTU {
		return nil, invalid("htu does not match the normalized request URI")
	}
	issuedAt := time.Unix(claims.IAT, 0)
	now := request.Now
	if now.IsZero() {
		now = time.Now()
	}
	if issuedAt.Before(now.Add(-maxProofAge)) {
		return nil, invalid("iat is older than five minutes")
	}
	if issuedAt.After(now.Add(maxFutureIAT)) {
		return nil, invalid("iat is more than 60 seconds in the future")
	}
	if request.AccessToken != "" {
		if claims.ATH == "" || claims.ATH != AccessTokenHash(request.AccessToken) {
			return nil, invalid("ath does not match the access token")
		}
	} else if claims.ATH != "" {
		return nil, invalid("ath is not valid without an access token")
	}
	if request.Nonce != "" && claims.Nonce != request.Nonce {
		return nil, invalid("nonce does not match the expected nonce")
	}
	thumbprintBytes, err := publicJWK.Thumbprint(crypto.SHA256)
	if err != nil {
		return nil, invalid("public JWK thumbprint could not be calculated")
	}
	return &VerifiedProof{
		Claims:     ProofClaims(claims),
		Thumbprint: base64.RawURLEncoding.EncodeToString(thumbprintBytes),
		PublicKey:  publicKey,
	}, nil
}

func hasPrivateMaterial(key jwk.Key) bool {
	for _, name := range []string{"d", "p", "q", "dp", "dq", "qi", "oth", "k"} {
		if key.Has(name) {
			return true
		}
	}
	return false
}
