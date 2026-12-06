package config

import "testing"

func TestLoadClientConfigProfiles(t *testing.T) {
	tests := []struct {
		name        string
		environment map[string]string
		profile     ClientProfile
		clientID    string
		secret      string
	}{
		{
			name: "public profile does not require a secret",
			environment: map[string]string{
				"OAUTH_PROFILE":       "public",
				"KC_PUBLIC_CLIENT_ID": "spa-client",
				"KC_ISSUER_URL":       "http://localhost:8080/realms/myrealm/",
			},
			profile:  ProfilePublic,
			clientID: "spa-client",
		},
		{
			name: "confidential profile",
			environment: map[string]string{
				"OAUTH_PROFILE":                 "confidential",
				"KC_CONFIDENTIAL_CLIENT_ID":     "bff-client",
				"KC_CONFIDENTIAL_CLIENT_SECRET": "bff-secret",
				"BASE_URL":                      "http://localhost:8081/",
			},
			profile:  ProfileConfidential,
			clientID: "bff-client",
			secret:   "bff-secret",
		},
		{
			name: "confidential PAR profile",
			environment: map[string]string{
				"OAUTH_PROFILE":                     "confidential-par",
				"KC_CONFIDENTIAL_PAR_CLIENT_ID":     "par-client",
				"KC_CONFIDENTIAL_PAR_CLIENT_SECRET": "par-secret",
			},
			profile:  ProfileConfidentialPAR,
			clientID: "par-client",
			secret:   "par-secret",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			config, err := LoadClientConfigFrom(func(name string) string {
				return test.environment[name]
			})
			if err != nil {
				t.Fatalf("LoadClientConfigFrom() error = %v", err)
			}
			if config.Profile != test.profile {
				t.Errorf("Profile = %q, want %q", config.Profile, test.profile)
			}
			if config.ClientID != test.clientID {
				t.Errorf("ClientID = %q, want %q", config.ClientID, test.clientID)
			}
			if config.ClientSecret != test.secret {
				t.Errorf("ClientSecret was not loaded for profile %q", test.profile)
			}
			if config.RedirectURL() != "http://localhost:8081/callback" {
				t.Errorf("RedirectURL() = %q", config.RedirectURL())
			}
		})
	}
}

func TestLoadClientConfigDefaultsToConfidential(t *testing.T) {
	config, err := LoadClientConfigFrom(func(name string) string {
		if name == "KC_CONFIDENTIAL_CLIENT_SECRET" {
			return "test-confidential-secret"
		}
		return ""
	})
	if err != nil {
		t.Fatalf("LoadClientConfigFrom() error = %v", err)
	}
	if config.Profile != ProfileConfidential {
		t.Fatalf("Profile = %q, want %q", config.Profile, ProfileConfidential)
	}
	if config.ClientID != "myapp-confidential" {
		t.Errorf("ClientID = %q", config.ClientID)
	}
	if config.IssuerURL != "http://localhost:8080/realms/myrealm" {
		t.Errorf("IssuerURL = %q", config.IssuerURL)
	}
	if config.ResourceServerURL != "http://localhost:8082/users/me" {
		t.Errorf("ResourceServerURL = %q", config.ResourceServerURL)
	}
}

func TestLoadClientConfigRejectsMissingConfidentialSecret(t *testing.T) {
	_, err := LoadClientConfigFrom(func(name string) string {
		if name == "OAUTH_PROFILE" {
			return "confidential"
		}
		return ""
	})
	if err == nil {
		t.Fatal("expected an error when a confidential profile has no secret")
	}
}

func TestParseClientProfileRejectsUnknownValue(t *testing.T) {
	if _, err := ParseClientProfile("unknown"); err == nil {
		t.Fatal("expected an unsupported profile error")
	}
}

func TestLoadResourceServerConfigNonceDefaultsAndToggle(t *testing.T) {
	getenv := func(name string) string {
		if name == "KC_ISSUER_URL" {
			return "http://localhost:8080/realms/myrealm/"
		}
		return ""
	}
	config, err := LoadResourceServerConfigFrom(getenv)
	if err != nil {
		t.Fatal(err)
	}
	if !config.NonceEnabled || config.Address != ":8082" || config.Audience != "dpop-api" {
		t.Fatalf("unexpected resource server defaults: %+v", config)
	}
	config, err = LoadResourceServerConfigFrom(func(name string) string {
		if name == "RESOURCE_DPOP_NONCE_ENABLED" {
			return "false"
		}
		return getenv(name)
	})
	if err != nil {
		t.Fatal(err)
	}
	if config.NonceEnabled {
		t.Fatal("nonce toggle did not disable nonce enforcement")
	}
}
