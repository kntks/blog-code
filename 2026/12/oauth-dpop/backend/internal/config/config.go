package config

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
)

// ClientProfile identifies one of the OAuth client configurations used by the
// learning application.
type ClientProfile string

const (
	ProfilePublic          ClientProfile = "public"
	ProfileConfidential    ClientProfile = "confidential"
	ProfileConfidentialPAR ClientProfile = "confidential-par"
)

// ClientConfig contains settings for the Go client-server process.
type ClientConfig struct {
	Profile           ClientProfile
	IssuerURL         string
	ClientID          string
	ClientSecret      string
	BaseURL           string
	ResourceServerURL string
}

// RedirectURL returns the callback URL registered for the Go client-server.
func (c ClientConfig) RedirectURL() string {
	return strings.TrimRight(c.BaseURL, "/") + "/callback"
}

// ResourceServerConfig contains the listener, issuer, audience, and nonce
// settings used by the Resource Server command.
type ResourceServerConfig struct {
	IssuerURL    string
	Audience     string
	Address      string
	NonceEnabled bool
}

// ParseClientProfile returns a typed profile and rejects unknown values.
func ParseClientProfile(value string) (ClientProfile, error) {
	profile := ClientProfile(strings.TrimSpace(value))
	switch profile {
	case ProfilePublic, ProfileConfidential, ProfileConfidentialPAR:
		return profile, nil
	default:
		return "", fmt.Errorf("unsupported OAuth client profile %q", value)
	}
}

// LoadClientConfig loads the selected profile from the process environment.
func LoadClientConfig() (ClientConfig, error) {
	return LoadClientConfigFrom(os.Getenv)
}

// LoadClientConfigFrom is the environment-independent loader used by tests.
func LoadClientConfigFrom(getenv func(string) string) (ClientConfig, error) {
	profileValue := strings.TrimSpace(getenv("OAUTH_PROFILE"))
	if profileValue == "" {
		profileValue = string(ProfileConfidential)
	}
	profile, err := ParseClientProfile(profileValue)
	if err != nil {
		return ClientConfig{}, err
	}

	issuerURL := strings.TrimSpace(getenv("KC_ISSUER_URL"))
	if issuerURL == "" {
		realm := strings.TrimSpace(getenv("KC_REALM"))
		if realm == "" {
			realm = "myrealm"
		}
		issuerURL = fmt.Sprintf("http://localhost:8080/realms/%s", realm)
	}

	clientIDEnv, defaultClientID := profileSettings(profile)
	clientID := strings.TrimSpace(getenv(clientIDEnv))
	if clientID == "" {
		// KC_CLIENT_ID and KC_CLIENT_SECRET preserve compatibility with existing
		// local .env files while profile-specific variables remain preferred.
		clientID = strings.TrimSpace(getenv("KC_CLIENT_ID"))
	}
	if clientID == "" {
		clientID = defaultClientID
	}
	if clientID == "" {
		return ClientConfig{}, errors.New("OAuth client ID is required")
	}

	clientSecret := ""
	if profile != ProfilePublic {
		clientSecret = strings.TrimSpace(getenv(secretEnv(profile)))
		if clientSecret == "" {
			clientSecret = strings.TrimSpace(getenv("KC_CLIENT_SECRET"))
		}
		if clientSecret == "" {
			return ClientConfig{}, fmt.Errorf("%s is required for the %s profile", secretEnv(profile), profile)
		}
	}

	baseURL := strings.TrimSpace(getenv("BASE_URL"))
	if baseURL == "" {
		baseURL = "http://localhost:8081"
	}
	resourceServerURL := strings.TrimSpace(getenv("RESOURCE_SERVER_URL"))
	if resourceServerURL == "" {
		resourceServerURL = "http://localhost:8082/users/me"
	}

	return ClientConfig{
		Profile:           profile,
		IssuerURL:         strings.TrimRight(issuerURL, "/"),
		ClientID:          clientID,
		ClientSecret:      clientSecret,
		BaseURL:           strings.TrimRight(baseURL, "/"),
		ResourceServerURL: strings.TrimSpace(resourceServerURL),
	}, nil
}

// LoadResourceServerConfig loads settings needed by the Resource Server
// process without requiring any OAuth client credentials.
func LoadResourceServerConfig() (ResourceServerConfig, error) {
	return LoadResourceServerConfigFrom(os.Getenv)
}

// LoadResourceServerConfigFrom is the environment-independent resource server
// loader used by tests.
func LoadResourceServerConfigFrom(getenv func(string) string) (ResourceServerConfig, error) {
	issuerURL := strings.TrimSpace(getenv("KC_ISSUER_URL"))
	if issuerURL == "" {
		realm := strings.TrimSpace(getenv("KC_REALM"))
		if realm == "" {
			realm = "myrealm"
		}
		issuerURL = fmt.Sprintf("http://localhost:8080/realms/%s", realm)
	}

	audience := strings.TrimSpace(getenv("RESOURCE_AUDIENCE"))
	if audience == "" {
		audience = "dpop-api"
	}
	address := strings.TrimSpace(getenv("RESOURCE_SERVER_ADDR"))
	if address == "" {
		address = ":8082"
	}
	nonceEnabled := true
	if value := strings.TrimSpace(getenv("RESOURCE_DPOP_NONCE_ENABLED")); value != "" {
		parsed, err := strconv.ParseBool(value)
		if err != nil {
			return ResourceServerConfig{}, fmt.Errorf("RESOURCE_DPOP_NONCE_ENABLED: %w", err)
		}
		nonceEnabled = parsed
	}

	return ResourceServerConfig{
		IssuerURL:    strings.TrimRight(issuerURL, "/"),
		Audience:     audience,
		Address:      address,
		NonceEnabled: nonceEnabled,
	}, nil
}

func profileSettings(profile ClientProfile) (envName, defaultValue string) {
	switch profile {
	case ProfilePublic:
		return "KC_PUBLIC_CLIENT_ID", "myapp"
	case ProfileConfidential:
		return "KC_CONFIDENTIAL_CLIENT_ID", "myapp-confidential"
	case ProfileConfidentialPAR:
		return "KC_CONFIDENTIAL_PAR_CLIENT_ID", "myapp-confidential-par"
	default:
		return "", ""
	}
}

func secretEnv(profile ClientProfile) string {
	switch profile {
	case ProfilePublic:
		return ""
	case ProfileConfidential:
		return "KC_CONFIDENTIAL_CLIENT_SECRET"
	case ProfileConfidentialPAR:
		return "KC_CONFIDENTIAL_PAR_CLIENT_SECRET"
	default:
		return ""
	}
}
