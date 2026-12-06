const env = import.meta.env;

export const authConfig = {
  issuer: (env.VITE_OIDC_ISSUER ?? "http://localhost:8080/realms/myrealm").replace(/\/$/, ""),
  clientId: env.VITE_PUBLIC_CLIENT_ID ?? "myapp",
  get redirectUri(): string {
    return env.VITE_PUBLIC_REDIRECT_URI ?? `${window.location.origin}/public/callback`;
  },
  get authorizationEndpoint(): string {
    return `${this.issuer}/protocol/openid-connect/auth`;
  },
  get tokenEndpoint(): string {
    return `${this.issuer}/protocol/openid-connect/token`;
  },
  get jwksEndpoint(): string {
    return `${this.issuer}/protocol/openid-connect/certs`;
  },
};

export const resourceEndpoint = env.VITE_RESOURCE_SERVER_URL ?? "http://localhost:8082/users/me";
export const apiBaseUrl = env.VITE_RESOURCE_SERVER_BASE_URL ?? "http://localhost:8082";
