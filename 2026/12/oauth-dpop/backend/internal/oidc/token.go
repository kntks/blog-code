package oidc

import (
	"fmt"

	"github.com/lestrrat-go/jwx/v3/jwk"
	"github.com/lestrrat-go/jwx/v3/jws"
	"github.com/lestrrat-go/jwx/v3/jwt"
)

// VerifyAccessToken verifies an access-token signature and registered time
// claims for callers that apply issuer and audience policy separately.
func VerifyAccessToken(rawToken string, keys jwk.Set) (jwt.Token, error) {
	token, err := jwt.ParseString(
		rawToken,
		jwt.WithKeySet(keys, jws.WithInferAlgorithmFromKey(true)),
		jwt.WithRequiredClaim(jwt.ExpirationKey),
	)
	if err != nil {
		return nil, fmt.Errorf("access token verification failed: %w", err)
	}
	return token, nil
}

// VerifyResourceAccessToken checks the registered token constraints and
// requires a DPoP confirmation thumbprint for the configured Resource Server.
func VerifyResourceAccessToken(rawToken string, keys jwk.Set, issuer, audience string) (jwt.Token, string, error) {
	token, err := jwt.ParseString(
		rawToken,
		jwt.WithKeySet(keys, jws.WithInferAlgorithmFromKey(true)),
		jwt.WithIssuer(issuer),
		jwt.WithAudience(audience),
		jwt.WithRequiredClaim(jwt.ExpirationKey),
	)
	if err != nil {
		return nil, "", fmt.Errorf("access token verification failed: %w", err)
	}
	var confirmation map[string]any
	if err := token.Get("cnf", &confirmation); err != nil {
		return nil, "", fmt.Errorf("access token is not DPoP-bound")
	}
	thumbprint, ok := confirmation["jkt"].(string)
	if !ok || thumbprint == "" {
		return nil, "", fmt.Errorf("access token is not DPoP-bound")
	}
	return token, thumbprint, nil
}

// VerifyIDToken verifies an ID Token signature, issuer, audience, expiration,
// and the nonce for an active authorization transaction.
func VerifyIDToken(rawToken string, keys jwk.Set, clientID, issuer, expectedNonce string) (jwt.Token, error) {
	token, err := jwt.ParseString(
		rawToken,
		jwt.WithKeySet(keys, jws.WithInferAlgorithmFromKey(true)),
		jwt.WithIssuer(issuer),
		jwt.WithAudience(clientID),
		jwt.WithRequiredClaim(jwt.ExpirationKey),
	)
	if err != nil {
		return nil, fmt.Errorf("ID Token verification failed: %w", err)
	}
	if expectedNonce != "" {
		var nonce string
		if err := token.Get("nonce", &nonce); err != nil || nonce != expectedNonce {
			return nil, fmt.Errorf("ID Token nonce mismatch")
		}
	}
	return token, nil
}
