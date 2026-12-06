import { authConfig } from "./config";
import { getDpopJkt } from "./dpop";
import { createCodeChallenge, createCodeVerifier, createState } from "./pkce";

type AuthorizationState = {
  codeVerifier: string;
};

export async function login(): Promise<void> {
  const codeVerifier = createCodeVerifier();

  const codeChallenge = await createCodeChallenge(codeVerifier);

  const state = createState();

  const dpopJkt = await getDpopJkt();

  const data: AuthorizationState = {
    codeVerifier,
  };

  sessionStorage.setItem(`oauth:${state}`, JSON.stringify(data));

  const authZ = new URL(authConfig.authorizationEndpoint);

  authZ.searchParams.set("client_id", authConfig.clientId);

  authZ.searchParams.set("redirect_uri", authConfig.redirectUri);

  authZ.searchParams.set("response_type", "code");

  authZ.searchParams.set("response_mode", "query");

  authZ.searchParams.set("scope", "openid profile email");

  authZ.searchParams.set("state", state);

  authZ.searchParams.set("code_challenge", codeChallenge);

  authZ.searchParams.set("code_challenge_method", "S256");

  authZ.searchParams.set("dpop_jkt", dpopJkt);

  window.location.assign(authZ.toString());
}
