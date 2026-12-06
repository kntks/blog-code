package dpop

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"fmt"

	"github.com/lestrrat-go/jwx/v3/jwk"
)

// KeyPair is an in-memory ES256 key and its public JWK. The private key is
// intentionally not exposed or serialized by this package.
type KeyPair struct {
	privateKey *ecdsa.PrivateKey
	publicJWK  jwk.Key
	thumbprint string
}

// GenerateKeyPair creates a fresh P-256 key for one DPoP proof-of-possession
// context.
func GenerateKeyPair() (*KeyPair, error) {
	privateKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate DPoP key: %w", err)
	}
	publicJWK, err := jwk.Import(&privateKey.PublicKey)
	if err != nil {
		return nil, fmt.Errorf("export DPoP public JWK: %w", err)
	}
	thumbprintBytes, err := publicJWK.Thumbprint(crypto.SHA256)
	if err != nil {
		return nil, fmt.Errorf("calculate DPoP JWK thumbprint: %w", err)
	}
	return &KeyPair{
		privateKey: privateKey,
		publicJWK:  publicJWK,
		thumbprint: base64.RawURLEncoding.EncodeToString(thumbprintBytes),
	}, nil
}

// Thumbprint returns the RFC 7638 SHA-256 thumbprint of this key's public JWK.
func (k *KeyPair) Thumbprint() string {
	if k == nil {
		return ""
	}
	return k.thumbprint
}

// PublicJWK returns a copy of the public-only JWK suitable for a DPoP header.
func (k *KeyPair) PublicJWK() (jwk.Key, error) {
	if k == nil || k.publicJWK == nil {
		return nil, fmt.Errorf("DPoP key pair is empty")
	}
	return k.publicJWK.Clone()
}
