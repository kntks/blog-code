package oauth

import (
	"fmt"
	"net/url"
)

// BuildAuthorizationURL creates a standard Authorization Code request URL.
func BuildAuthorizationURL(endpoint, clientID, redirectURI, state, nonce, challenge string) (string, error) {
	return buildAuthorizationURL(endpoint, authorizationParameters(clientID, redirectURI, state, nonce, challenge))
}

// BuildDPoPAuthorizationURL adds the RFC 9449 dpop_jkt authorization-code
// binding to the standard PKCE Authorization Code request.
func BuildDPoPAuthorizationURL(endpoint, clientID, redirectURI, state, nonce, challenge, jkt string) (string, error) {
	if jkt == "" {
		return "", fmt.Errorf("DPoP JWK thumbprint is required")
	}
	parameters := authorizationParameters(clientID, redirectURI, state, nonce, challenge)
	parameters.Set("dpop_jkt", jkt)
	return buildAuthorizationURL(endpoint, parameters)
}

func authorizationParameters(clientID, redirectURI, state, nonce, challenge string) url.Values {
	return url.Values{
		"response_type":         {"code"},
		"client_id":             {clientID},
		"redirect_uri":          {redirectURI},
		"scope":                 {"openid profile email"},
		"state":                 {state},
		"nonce":                 {nonce},
		"code_challenge":        {challenge},
		"code_challenge_method": {"S256"},
	}
}

func buildAuthorizationURL(endpoint string, parameters url.Values) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil {
		return "", fmt.Errorf("parse authorization endpoint: %w", err)
	}
	if parsed.Scheme == "" || parsed.Host == "" {
		return "", fmt.Errorf("authorization endpoint must be an absolute URL")
	}
	query := parsed.Query()
	for key, values := range parameters {
		for _, value := range values {
			query.Add(key, value)
		}
	}
	parsed.RawQuery = query.Encode()
	return parsed.String(), nil
}

// BuildPARAuthorizationURL creates the front-channel request that references
// a previously pushed authorization request.
func BuildPARAuthorizationURL(authEndpoint, clientID, requestURI string) (string, error) {
	return buildAuthorizationURL(authEndpoint, url.Values{
		"client_id":   {clientID},
		"request_uri": {requestURI},
	})
}
