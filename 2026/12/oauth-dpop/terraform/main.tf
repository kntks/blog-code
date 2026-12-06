resource "keycloak_realm" "myrealm" {
  realm                    = var.realm_name
  enabled                  = true
  access_token_lifespan    = "1m0s"
  ssl_required             = "external"
  login_with_email_allowed = true
  duplicate_emails_allowed = false
  registration_allowed     = true
  verify_email             = false

  internationalization {
    default_locale = "ja"
    supported_locales = [
      "ja",
    ]
  }
  otp_policy {
    algorithm         = "HmacSHA1"
    digits            = 6
    initial_counter   = 0
    look_ahead_window = 1
    period            = 30
    type              = "totp"
  }
}

resource "keycloak_user" "demo" {
  realm_id         = keycloak_realm.myrealm.id
  username         = var.demo_user_username
  first_name       = "Demo"
  last_name        = "User"
  enabled          = true
  email            = "myuser@example.invalid"
  email_verified   = false
  required_actions = []
  initial_password {
    value     = var.demo_user_password
    temporary = false
  }
}

locals {
  clients = {
    public = {
      id            = var.public_client_id
      access_type   = "PUBLIC"
      secret        = null
      redirect_uris = ["${var.frontend_url}/*"]
      web_origins   = [var.frontend_url]
      require_par   = false
    }
    confidential = {
      id            = var.confidential_client_id
      access_type   = "CONFIDENTIAL"
      secret        = var.confidential_client_secret
      redirect_uris = ["${var.backend_url}/callback"]
      web_origins   = []
      require_par   = false
    }
    confidential_par = {
      id            = var.confidential_par_client_id
      access_type   = "CONFIDENTIAL"
      secret        = var.confidential_par_client_secret
      redirect_uris = ["${var.backend_url}/callback"]
      web_origins   = []
      require_par   = true
    }
  }
}

# Client-level lifespan is expressed in seconds; the provider models it as a string.
resource "keycloak_openid_client" "dpop" {
  for_each = local.clients

  realm_id                              = keycloak_realm.myrealm.id
  name                                  = each.key
  client_id                             = each.value.id
  access_type                           = each.value.access_type
  client_authenticator_type             = "client-secret"
  client_secret_wo                      = each.value.secret
  client_secret_wo_version              = each.value.secret == null ? null : 1
  standard_flow_enabled                 = true
  implicit_flow_enabled                 = false
  direct_access_grants_enabled          = false
  service_accounts_enabled              = false
  pkce_code_challenge_method            = "S256"
  require_dpop_bound_tokens             = true
  access_token_lifespan                 = "60"
  full_scope_allowed                    = false
  valid_redirect_uris                   = each.value.redirect_uris
  valid_post_logout_redirect_uris       = each.value.redirect_uris
  web_origins                           = each.value.web_origins
  use_refresh_tokens                    = true
  use_refresh_tokens_client_credentials = false
  extra_config = merge(
    {
      "dpop-demo-client" = "true"
    },
    each.value.require_par ? {
      "require.pushed.authorization.requests" = "true"
    } : {}
  )
}

resource "keycloak_realm_client_policy_profile" "dpop" {
  name     = "dpop-client-profile"
  realm_id = keycloak_realm.myrealm.id

  executor {
    name = "dpop-bind-enforcer"

    configuration = {
      "enforce-authorization-code-binding-to-dpop" = "true"
    }
  }
}

resource "keycloak_realm_client_policy_profile_policy" "dpop" {
  name        = "dpop-demo-client-policy"
  realm_id    = keycloak_realm.myrealm.id
  description = "Require DPoP authorization-code binding for the three OAuth DPoP demo clients."
  profiles    = [keycloak_realm_client_policy_profile.dpop.name]

  condition {
    name = "client-type"

    configuration = {
      protocol = "openid-connect"
    }
  }

  condition {
    name = "client-attributes"

    configuration = {
      "is-negative-logic" = false
      attributes          = jsonencode([{ key = "dpop-demo-client", value = "true" }])
    }
  }

  depends_on = [keycloak_openid_client.dpop]
}

resource "keycloak_openid_audience_protocol_mapper" "dpop_api" {
  for_each = keycloak_openid_client.dpop

  realm_id                 = keycloak_realm.myrealm.id
  client_id                = each.value.id
  name                     = "dpop-api audience"
  included_custom_audience = "dpop-api"
  add_to_access_token      = true
  add_to_id_token          = false
}
