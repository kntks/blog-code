# OAuth DPoP learning application

Compare browser-owned **Public**, Go-owned **Confidential**, and **Confidential + PAR** clients against Keycloak 26.7.3. Read the [environment contract](../.env.example) for all input names. The learning article is managed separately and is not an integration deliverable or a target of the documentation check.

## Local architecture and security boundary

| Actor | URL | Responsibility |
| --- | --- | --- |
| Keycloak | `http://localhost:8080` | `myrealm`, login, code exchange, token issuance, PAR |
| Go client-server | `http://localhost:8081` | One BFF profile per process, `client_secret_basic`, server-owned tokens/keys/session |
| Go Resource Server | `http://localhost:8082/users/me` | Access Token signature/iss/aud/exp, Proof, binding, nonce and replay verification |
| React/Vite | `http://localhost:5173` | Public OAuth client, or BFF controls and sanitized timeline |

Docker Compose runs **Keycloak only**. Go and Vite run on the host. The BFF process selects `OAUTH_PROFILE=confidential` or `confidential-par`; the integration runner switches profiles sequentially on :8081 rather than starting conflicting listeners.

Public uses ES256 Web Crypto keys with non-extractable private keys, `jose`, PKCE S256 and `dpop_jkt`. Transaction keys live in IndexedDB, OAuth transaction values in sessionStorage, and tokens only in memory. Reload requires another login. Logout clears local authentication state; it is not a claim that the Keycloak SSO session or every previously issued token was revoked.

The BFF never returns raw Access Token, Refresh Token, client secret or private key to React. It uses an opaque HttpOnly, SameSite=Lax cookie and in-memory CSRF token. Requests must have the exact permitted Origin and mutations require CSRF. Cookies are `Secure=false` **only for this localhost HTTP demo**. Production requires HTTPS, Secure cookies, durable/multi-instance replay/session/nonce storage and removal of the learning controls. DPoP is not a replacement for TLS, authentication, authorization or XSS prevention.

## Setup

Run commands from `oauth-dpop`, not `frontend`, unless stated otherwise. Install Docker Compose, Python 3, the tools pinned in [mise.toml](../mise.toml), and Node 26.1.0 used by verification. Docker must be available to this shell.

```sh
cp .env.example .env
# Edit .env: replace every secret/password placeholder with a disposable local value.
# Do not commit .env or Terraform state; do not copy credentials into VITE_*.
mise install
mise exec node@26.1.0 -- pnpm -C frontend install --frozen-lockfile
mise exec node@26.1.0 -- pnpm -C frontend exec playwright install chromium
```

Required local inputs include `KC_BOOTSTRAP_ADMIN_USERNAME`, `KC_BOOTSTRAP_ADMIN_PASSWORD`, `TF_VAR_keycloak_admin_username`, `TF_VAR_keycloak_admin_password`, `TF_VAR_confidential_client_secret`, `TF_VAR_confidential_par_client_secret`, `TF_VAR_demo_user_username` and `TF_VAR_demo_user_password`. Bootstrap and Terraform administrator credentials must refer to the same local administrator. The runner maps Terraform client IDs/secrets to the Go profile variables without writing them to another file. Manual BFF startup needs the corresponding `KC_CONFIDENTIAL_CLIENT_SECRET` / `KC_CONFIDENTIAL_PAR_CLIENT_SECRET` set to those same values.

Terraform manages three clients with PKCE S256, code-to-key policy, `dpop-api` audience and an approximately 60-second Access Token lifetime. Scopes are `openid profile email`; `dpop-api` is an audience, not a custom scope. Only the PAR client requires PAR. If an existing user's password or a write-only client secret was changed outside this configuration, do not assume a no-change plan proves that the new local password/secret works; the live login tests verify actual use.

## Real integration: one command

```sh
./scripts/test-integration
# equivalent: mise run test:integration
```

The default command provisions the Terraform contract, checks the real Keycloak admin API, builds/starts the host servers, and runs the live Chromium suite. Keep ports :8081, :8082 and :5173 free; the runner refuses to kill a manually started application.

If this repository's Compose Keycloak is already running, it is **retained**, together with its volume and approved persistent Terraform fixture. If not, the runner starts a uniquely named isolated Compose project on :8080, uses temporary Terraform backend metadata/state, then removes its own project/volume on exit. An unrelated service on :8080 is not taken over. The isolated startup path still requires Docker image download and Terraform network/plugin access.

Owned process groups and temporary logs/artifacts are cleaned on success, failure and interruption. Browser traces/screenshots/videos are disabled in live mode, and private failure logs are not published because they can contain passwords or authorization URLs. Cleanup errors make the run fail. This is not a general cleanup command for existing Docker resources.

### When Terraform runs outside a restricted sandbox

Terraform providers use dynamically named Unix IPC sockets. A sandbox that allows the Docker socket can still reject provider sockets. Apply from your normal terminal, then run the same live tests without provisioning:

```sh
mise run tf:init
mise run tf:apply
./scripts/test-integration --preprovisioned
```

`--preprovisioned` requires the existing Compose instance and skips **only** Terraform execution. It still validates the real client settings/policy and all live browser cases. This mode does not verify Terraform tests or the default command's fresh-project lifecycle. It was used for the initial live verification. Subsequent user-run Terraform tests and the default integration command also passed against the existing Compose instance; fresh-project lifecycle remains unverified. See [PRG-010 evidence](../../docs/agent-plans/oauth-dpop/verification/PRG-010.md) for acceptance evidence and known limitations.

## Start the learning UI manually

```sh
docker compose up -d keycloak
mise run tf:init
mise run tf:apply
# In separate terminals, all from oauth-dpop:
mise exec -- go -C backend run ./cmd/resource-server
mise exec -- env OAUTH_PROFILE=confidential go -C backend run ./cmd/client-server
mise exec node@26.1.0 -- pnpm -C frontend exec vite --host 127.0.0.1 --port 5173 --strictPort
```

Open `http://localhost:5173`. To use the PAR page, stop **your own** BFF process and restart it with `OAUTH_PROFILE=confidential-par`. Select `body`, `header` or `both`; combined mode requires the same key for both mechanisms. Do not run two BFFs on :8081.

Configuration defaults are `KC_ISSUER_URL=http://localhost:8080/realms/myrealm`, `BASE_URL=http://localhost:8081`, `RESOURCE_SERVER_URL=http://localhost:8082/users/me`, `RESOURCE_SERVER_ADDR=:8082`, `RESOURCE_AUDIENCE=dpop-api` and `RESOURCE_DPOP_NONCE_ENABLED=true`. Public frontend overrides are `VITE_OIDC_ISSUER`, `VITE_PUBLIC_CLIENT_ID`, `VITE_PUBLIC_REDIRECT_URI`, `VITE_RESOURCE_SERVER_URL`; BFF location is `VITE_CONFIDENTIAL_BFF_URL`. None may contain a confidential credential.

## Read traces and run the failure lab

The root compares all three scenarios. Timelines show sanitized requests/responses, decoded JWT display data, Proof JWK thumbprint, `cnf.jkt`, `ath`, outcome and RFC links. Decoded claims are not verification. Traces expire after 30 minutes and stay in browser/process memory; there is no raw-token reveal control. Never export browser network captures, cookies, unmasked JWTs or login artifacts as article evidence.

Nonce is on by default. The UI off setting selects `/users/me-without-nonce`, restricted to loopback and the permitted Origin; it does not change `/users/me` or global server configuration. Both routes keep token, Proof, key, request-binding and replay checks. The preference is tab-local and resets on reload. With `RESOURCE_DPOP_NONCE_ENABLED=false`, the normal route no longer challenges; leave it true for nonce experiments.

**Keycloak 26.7.3 does not provide Authorization Server DPoP nonce support.** The toggle and retry experiment exercise only Go Resource Server nonce, [RFC 9449 §9](https://www.rfc-editor.org/rfc/rfc9449.html#section-9), not AS nonce (§8) or OIDC nonce.

Fixed cases are wrong key, reused Proof, wrong `htm`/`htu`/`ath`, six-minute-old `iat`, bound token as Bearer, missing/stale nonce and fresh-Proof retry. PAR also has local body/header key mismatch rejection before PAR is sent. The UI separates mutation, expected sequence and observed responses; unexpected success is not reported as the expected rejection. Replay is mapped to [RFC 9449 §11.1](https://www.rfc-editor.org/rfc/rfc9449.html#section-11.1), and PAR binding to [§10.1](https://www.rfc-editor.org/rfc/rfc9449.html#section-10.1). Internal explanations are **local lab inspections, not private Resource Server diagnostics**. Raw upstream bodies/descriptions are discarded.

Replay sends the same Proof twice on the nonce-free learning route. Stale nonce obtains a challenge, succeeds, then sends the previous nonce with a fresh `jti` after rotation. Retry signs a new Proof. Prerequisite failures stop the sequence. Lab nonce experiments can rotate the server nonce; ordinary access recovers through its existing one-retry behavior. BFF APIs accept only an allowlisted `failureCase`, never caller-provided URLs, tokens, keys or claims.

## Automated checks

```sh
# From oauth-dpop:
mise exec -- terraform -chdir=terraform fmt -check -recursive
mise exec -- terraform -chdir=terraform test
mise exec -- go -C backend test ./...
mise exec -- sh -c 'cd backend && golangci-lint run'
mise exec node@26.1.0 -- pnpm -C frontend exec vitest run
mise exec node@26.1.0 -- pnpm -C frontend run lint
mise exec node@26.1.0 -- pnpm -C frontend run build
./scripts/check-docs
./scripts/check-no-secrets
# Mock suite (dedicated :5174); no real Keycloak claim:
mise exec node@26.1.0 -- pnpm -C frontend exec playwright test --project=chromium --workers=1 --reporter=line
# Actual Keycloak; see provisioning modes above:
./scripts/test-integration --preprovisioned
```

Mock tests use real Web Crypto/JOSE where applicable but simulated remote responses. Live tests check real login, code exchange, Public token binding, refresh, Resource Server nonce retry, logout, three PAR modes and representative failures. Normal discovery ignores live specs; only the integration runner explicitly selects them. The configured browser matrix includes Chromium/Firefox/WebKit, but recorded live execution claims Chromium only.

For an external loopback Chromium, `PLAYWRIGHT_CDP_ENDPOINT=http://127.0.0.1:9222` uses the existing CDP fixture. Use a disposable browser profile and keep the debugging port inaccessible to others: anyone reaching it can control the browser. Do not weaken browser sandbox flags or server validation to make a test pass.
