mock_provider "keycloak" {}

run "dpop_client_profiles" {
  command = plan

  variables {
    keycloak_admin_username        = "admin"
    keycloak_admin_password        = "test-admin-password"
    realm_name                     = "test-realm"
    public_client_id               = "test-public"
    confidential_client_id         = "test-confidential"
    confidential_client_secret     = "test-confidential-secret"
    confidential_par_client_id     = "test-confidential-par"
    confidential_par_client_secret = "test-confidential-par-secret"
    demo_user_password             = "test-demo-password"
  }

  assert {
    condition     = keycloak_openid_client.dpop["public"].access_type == "PUBLIC" && keycloak_openid_client.dpop["public"].standard_flow_enabled && !keycloak_openid_client.dpop["public"].implicit_flow_enabled && keycloak_openid_client.dpop["public"].require_dpop_bound_tokens && keycloak_openid_client.dpop["public"].pkce_code_challenge_method == "S256"
    error_message = "The public client must use PKCE S256 and require DPoP-bound tokens."
  }

  assert {
    condition     = keycloak_openid_client.dpop["confidential"].access_type == "CONFIDENTIAL" && keycloak_openid_client.dpop["confidential"].standard_flow_enabled && !keycloak_openid_client.dpop["confidential"].implicit_flow_enabled && keycloak_openid_client.dpop["confidential"].require_dpop_bound_tokens && keycloak_openid_client.dpop["confidential"].pkce_code_challenge_method == "S256"
    error_message = "The confidential client must use PKCE S256 and require DPoP-bound tokens."
  }

  assert {
    condition     = keycloak_openid_client.dpop["confidential_par"].access_type == "CONFIDENTIAL" && keycloak_openid_client.dpop["confidential_par"].standard_flow_enabled && !keycloak_openid_client.dpop["confidential_par"].implicit_flow_enabled && keycloak_openid_client.dpop["confidential_par"].require_dpop_bound_tokens && keycloak_openid_client.dpop["confidential_par"].pkce_code_challenge_method == "S256"
    error_message = "The confidential PAR client must use PKCE S256 and require DPoP-bound tokens."
  }

  assert {
    condition     = keycloak_openid_client.dpop["confidential_par"].extra_config["require.pushed.authorization.requests"] == "true" && !contains(keys(keycloak_openid_client.dpop["public"].extra_config), "require.pushed.authorization.requests") && !contains(keys(keycloak_openid_client.dpop["confidential"].extra_config), "require.pushed.authorization.requests")
    error_message = "PAR must be required only for the confidential PAR client."
  }

  assert {
    condition     = alltrue([for client in values(keycloak_openid_client.dpop) : client.extra_config["dpop-demo-client"] == "true"])
    error_message = "All three DPoP clients must be selected by the DPoP authorization-code binding policy."
  }

  assert {
    condition     = keycloak_realm_client_policy_profile.dpop.executor[0].name == "dpop-bind-enforcer" && keycloak_realm_client_policy_profile.dpop.executor[0].configuration["enforce-authorization-code-binding-to-dpop"] == "true"
    error_message = "The DPoP policy profile must enforce authorization-code binding to the DPoP key."
  }

  assert {
    condition     = length(keycloak_realm_client_policy_profile_policy.dpop.profiles) == 1 && contains(keycloak_realm_client_policy_profile_policy.dpop.profiles, keycloak_realm_client_policy_profile.dpop.name)
    error_message = "The DPoP policy must attach the DPoP client profile."
  }

  assert {
    condition     = length(keycloak_realm_client_policy_profile_policy.dpop.condition) == 2 && keycloak_realm_client_policy_profile_policy.dpop.condition[0].name == "client-type" && keycloak_realm_client_policy_profile_policy.dpop.condition[1].name == "client-attributes"
    error_message = "The DPoP policy must be limited to tagged OpenID Connect clients."
  }

  assert {
    condition     = keycloak_realm_client_policy_profile_policy.dpop.condition[1].configuration.attributes == jsonencode([{ key = "dpop-demo-client", value = "true" }])
    error_message = "The DPoP policy must match the explicit demo-client tag."
  }

  assert {
    condition     = alltrue([for mapper in values(keycloak_openid_audience_protocol_mapper.dpop_api) : mapper.included_custom_audience == "dpop-api" && mapper.add_to_access_token])
    error_message = "All DPoP clients must receive the dpop-api audience in access tokens."
  }

  assert {
    condition     = keycloak_realm.myrealm.access_token_lifespan == "1m0s" && alltrue([for client in values(keycloak_openid_client.dpop) : client.access_token_lifespan == "60"])
    error_message = "Realm and client access-token lifetimes must be approximately 60 seconds."
  }

  assert {
    condition     = issensitive(var.keycloak_admin_password) && issensitive(var.confidential_client_secret) && issensitive(var.confidential_par_client_secret) && issensitive(var.demo_user_password)
    error_message = "All administrator, confidential-client, and demo-user passwords must be sensitive Terraform variables."
  }
}
