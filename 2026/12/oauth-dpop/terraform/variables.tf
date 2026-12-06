variable "keycloak_admin_username" {
  description = "Local Keycloak bootstrap administrator username."
  type        = string
  default     = "admin"
}

variable "keycloak_admin_password" {
  description = "Local Keycloak bootstrap administrator password."
  type        = string
  sensitive   = true
}

variable "keycloak_url" {
  description = "Base URL of the Keycloak instance."
  type        = string
  default     = "http://localhost:8080"
}

variable "realm_name" {
  type    = string
  default = "myrealm"
}

variable "public_client_id" {
  type    = string
  default = "myapp"
}

variable "confidential_client_id" {
  type    = string
  default = "myapp-confidential"
}

variable "confidential_client_secret" {
  type      = string
  sensitive = true
}

variable "confidential_par_client_id" {
  type    = string
  default = "myapp-confidential-par"
}

variable "confidential_par_client_secret" {
  type      = string
  sensitive = true
}

variable "frontend_url" {
  type    = string
  default = "http://localhost:5173"
}

variable "backend_url" {
  description = "Base URL of the Go client server."
  type        = string
  default     = "http://localhost:8081"
}

variable "demo_user_username" {
  type    = string
  default = "myuser"
}

variable "demo_user_password" {
  type      = string
  sensitive = true
}
