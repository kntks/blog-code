package integration

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

type clientContract struct {
	ClientID   string            `json:"clientId"`
	Public     bool              `json:"publicClient"`
	Standard   bool              `json:"standardFlowEnabled"`
	Implicit   bool              `json:"implicitFlowEnabled"`
	Direct     bool              `json:"directAccessGrantsEnabled"`
	Attributes map[string]string `json:"attributes"`
}

func validClient(c clientContract, public, par bool) bool {
	return c.Public == public && c.Standard && !c.Implicit && !c.Direct &&
		c.Attributes["pkce.code.challenge.method"] == "S256" &&
		c.Attributes["dpop.bound.access.tokens"] == "true" &&
		c.Attributes["dpop-demo-client"] == "true" &&
		c.Attributes["access.token.lifespan"] == "60" &&
		(c.Attributes["require.pushed.authorization.requests"] == "true") == par
}

func TestClientContract(t *testing.T) {
	c := clientContract{Public: true, Standard: true, Attributes: map[string]string{
		"pkce.code.challenge.method": "S256", "dpop.bound.access.tokens": "true", "dpop-demo-client": "true", "access.token.lifespan": "60"}}
	if !validClient(c, true, false) {
		t.Fatal("valid fixture rejected")
	}
	for _, field := range []string{"pkce.code.challenge.method", "dpop.bound.access.tokens", "access.token.lifespan"} {
		previous := c.Attributes[field]
		c.Attributes[field] = "invalid"
		if validClient(c, true, false) {
			t.Errorf("invalid %s accepted", field)
		}
		c.Attributes[field] = previous
	}
	c.Direct = true
	if validClient(c, true, false) {
		t.Fatal("direct grants accepted")
	}
}

func TestLiveKeycloakContract(t *testing.T) {
	if os.Getenv("DPOP_LIVE") != "1" {
		t.Skip("real Keycloak check is enabled by scripts/test-integration")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	client := &http.Client{Timeout: 5 * time.Second, CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }}
	admin := os.Getenv("TF_VAR_keycloak_admin_username")
	if admin == "" {
		admin = "admin"
	}
	form := url.Values{"client_id": {"admin-cli"}, "grant_type": {"password"}, "username": {admin}, "password": {os.Getenv("TF_VAR_keycloak_admin_password")}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://localhost:8080/realms/master/protocol/openid-connect/token", strings.NewReader(form.Encode()))
	if err != nil {
		t.Fatal("admin request construction failed")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var tokens struct {
		AccessToken string `json:"access_token"`
	}
	readJSON(t, client, req, &tokens)
	if tokens.AccessToken == "" {
		t.Fatal("admin authentication failed")
	}
	get := func(path string, target any) {
		request, requestErr := http.NewRequestWithContext(ctx, http.MethodGet, "http://localhost:8080/admin/"+path, nil)
		if requestErr != nil {
			t.Fatal("admin request construction failed")
		}
		request.Header.Set("Authorization", "Bearer "+tokens.AccessToken)
		readJSON(t, client, request, target)
	}
	var info struct {
		SystemInfo struct {
			Version string `json:"version"`
		} `json:"systemInfo"`
	}
	get("serverinfo", &info)
	if info.SystemInfo.Version != "26.7.3" {
		t.Fatal("integration requires Keycloak 26.7.3")
	}
	for _, kind := range []string{"public", "confidential", "confidential_par"} {
		id := os.Getenv("KC_" + strings.ToUpper(kind) + "_CLIENT_ID")
		var clients []clientContract
		get("realms/myrealm/clients?clientId="+url.QueryEscape(id), &clients)
		if len(clients) != 1 || clients[0].ClientID != id || !validClient(clients[0], kind == "public", kind == "confidential_par") {
			t.Fatalf("%s client contract failed", kind)
		}
	}
	var profiles struct {
		Profiles []struct {
			Name      string `json:"name"`
			Executors []struct {
				Executor      string         `json:"executor"`
				Configuration map[string]any `json:"configuration"`
			} `json:"executors"`
		} `json:"profiles"`
	}
	get("realms/myrealm/client-policies/profiles", &profiles)
	bound := false
	for _, profile := range profiles.Profiles {
		if profile.Name == "dpop-client-profile" {
			for _, executor := range profile.Executors {
				if executor.Executor == "dpop-bind-enforcer" && (executor.Configuration["enforce-authorization-code-binding-to-dpop"] == true || executor.Configuration["enforce-authorization-code-binding-to-dpop"] == "true") {
					bound = true
				}
			}
		}
	}
	if !bound {
		t.Fatal("code-to-key enforcement profile missing")
	}
	var policies struct {
		Policies []struct {
			Name     string   `json:"name"`
			Enabled  bool     `json:"enabled"`
			Profiles []string `json:"profiles"`
		} `json:"policies"`
	}
	get("realms/myrealm/client-policies/policies", &policies)
	active := false
	for _, policy := range policies.Policies {
		if policy.Name == "dpop-demo-client-policy" && policy.Enabled {
			for _, name := range policy.Profiles {
				if name == "dpop-client-profile" {
					active = true
				}
			}
		}
	}
	if !active {
		t.Fatal("code-to-key enforcement policy is not active")
	}
}

func readJSON(t *testing.T, client *http.Client, request *http.Request, target any) {
	t.Helper()
	response, err := client.Do(request)
	if err != nil {
		t.Fatal("Keycloak request failed")
	}
	defer func() { _ = response.Body.Close() }()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("Keycloak returned HTTP %d", response.StatusCode)
	}
	if json.NewDecoder(io.LimitReader(response.Body, 1<<20)).Decode(target) != nil {
		t.Fatal("invalid Keycloak JSON response")
	}
}
