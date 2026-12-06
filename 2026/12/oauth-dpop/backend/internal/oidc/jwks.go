package oidc

import (
	"context"
	"fmt"
	"io"
	"net/http"

	"github.com/lestrrat-go/jwx/v3/jwk"
)

// FetchJWKS retrieves and parses an issuer's JSON Web Key Set.
func FetchJWKS(ctx context.Context, client *http.Client, jwksURI string) (jwk.Set, error) {
	if client == nil {
		client = http.DefaultClient
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, jwksURI, nil)
	if err != nil {
		return nil, fmt.Errorf("create JWKS request: %w", err)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("JWKS request failed: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("JWKS endpoint returned status %d", resp.StatusCode)
	}
	keys, err := jwk.ParseReader(io.LimitReader(resp.Body, 4<<20), jwk.WithRejectDuplicateKID(true))
	if err != nil {
		return nil, fmt.Errorf("JWKS decode failed: %w", err)
	}
	if keys.Len() == 0 {
		return nil, fmt.Errorf("JWKS contains no keys")
	}
	return keys, nil
}
