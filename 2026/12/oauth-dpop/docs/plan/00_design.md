# OAuth DPoP 学習アプリ設計

## 1. 目的

RFC 9449 の DPoP（Demonstrating Proof of Possession）を、次の3構成で比較・観察できる学習用アプリを作成する。

1. Public Client + DPoP
2. Confidential Client + DPoP
3. Confidential Client + PAR + DPoP

正常系だけでなく、DPoP Proof の再利用、鍵不一致、`htm`・`htu`・`ath`不一致、nonce challenge なども再現し、DPoP がどの攻撃や実装ミスを防ぐのかを確認できることを目標とする。

本リポジトリは学習用途であり、localhost 上では TLS を使用しない。RFC 9449 の本番利用では HTTPS が必須であり、この構成をそのまま本番利用してはならない。

## 2. スコープ

### 対象

- Authorization Code Flow
- 3構成すべてで PKCE S256
- DPoP-bound Access Token
- Refresh Token による更新
- 認可コードとDPoP鍵のbinding
- RFC 9449 §10.1 の2種類のPAR連携
- Resource ServerでのDPoP Proof検証
- Resource Server nonce
- replay検知
- 代表的な失敗系の学習UI

### 対象外

- Authorization Serverの自作
- KeycloakへのDPoP nonce拡張
- `private_key_jwt`
- Dynamic Client Registration
- 独自API scopeによる認可
- 複数インスタンス向け共有store
- 本番デプロイ

## 3. システム構成

```text
React + Vite :5173
├── Public Client + DPoP
│   ├── Keycloak :8080 へ直接認可・Token要求
│   └── Resource Server :8082 へ直接DPoP付きアクセス
│
├── Confidential Client + DPoP
│   └── Go Client Server :8081
│       ├── client_secret_basic
│       ├── Token・DPoP鍵・sessionを保持
│       └── Resource Server :8082 へDPoP付きアクセス
│
└── Confidential Client + PAR + DPoP
    └── Go Client Server :8081
        ├── PAR body / DPoP headerを選択
        ├── client_secret_basic
        └── Resource Server :8082 へDPoP付きアクセス

Keycloak :8080
└── 既存の myrealm を使用
```

| Actor | URL |
|---|---|
| React/Vite | `http://localhost:5173` |
| Keycloak | `http://localhost:8080` |
| Go Confidential Client | `http://localhost:8081` |
| Go Resource Server | `http://localhost:8082` |

Docker ComposeはKeycloakだけに使用する。Frontendと2つのGoプロセスはホスト上で起動する。

## 4. シナリオ比較

| 項目 | Public | Confidential | Confidential + PAR |
|---|---|---|---|
| OAuth Client | React | Go | Go |
| Client認証 | なし | `client_secret_basic` | `client_secret_basic` |
| PKCE S256 | あり | あり | あり |
| DPoP鍵 | ブラウザsession単位 | Go session単位 | Go session単位 |
| 認可コードbinding | `dpop_jkt` | `dpop_jkt` | PAR bodyまたはDPoP header |
| PAR | なし | なし | 必須 |
| Token保持 | ブラウザメモリ | Go | Go |
| Refresh | DPoP鍵へbinding | client認証 + DPoP | client認証 + DPoP |

要求scopeは`openid profile email`とする。Resource Serverのaudienceは`dpop-api`とし、独自scopeは要求しない。

## 5. Frontend設計

### 5.1 ルート

- `/`: 3方式の比較と学習の入口
- `/public`: Public Clientの操作とtimeline
- `/public/callback`: Public Clientのauthorization callback
- `/confidential`: Confidential Clientの操作とtimeline
- `/confidential-par`: PAR構成の操作とtimeline

### 5.2 Public Clientの状態

- `jose`とWeb Crypto APIでES256 DPoP Proofを生成する。
- DPoP秘密鍵はnon-extractableな`CryptoKey`とする。
- DPoP鍵は認可トランザクションごとに生成し、IndexedDBに保持する。
- `state`、PKCE verifier、OIDC nonceは`sessionStorage`に保持する。
- Access TokenとRefresh Tokenはメモリだけに保持する。
- ページ再読込後は再ログインとする。
- Logout時にToken、OAuth状態、DPoP鍵を破棄する。

### 5.3 Confidential Clientの境界

ReactへAccess Token、Refresh Token、client secret、DPoP秘密鍵を返さない。Reactが保持するのはGo Client Serverが発行するopaqueなsession cookieとCSRF tokenだけとする。

## 6. Go Backend設計

同じGo moduleに2つの実行エントリを置く。

```text
backend/
├── cmd/
│   ├── client-server/
│   └── resource-server/
└── internal/
    ├── config/
    ├── dpop/
    ├── oauth/
    ├── oidc/
    ├── session/
    ├── store/
    └── trace/
```

既存のDiscovery、PKCE、PAR、Token交換、ID Token検証を段階的に上記packageへ抽出する。既存の`golang-jwt/jwt/v5`は`lestrrat-go/jwx/v3`へ置き換え、JWK、JWS、JWT処理を統一する。

Client profileはbooleanの組み合わせではなく、次の型付きprofileとして表現する。

- `public`
- `confidential`
- `confidential-par`

## 7. DPoP要件

DPoP ProofのJOSE headerを検証する。

- `typ=dpop+jwt`
- `alg=ES256`
- 公開鍵だけを含む`jwk`

payloadを検証する。

- `jti`
- `htm`
- queryとfragmentを除外した`htu`
- `iat`
- Resource Requestでは`ath`
- nonce要求時は`nonce`

Resource Serverはさらに次を検証する。

- `Authorization: DPoP <access_token>`
- DPoP headerが単一であること
- Access Tokenの署名、`iss`、`aud=dpop-api`、`exp`
- Access Tokenの`cnf.jkt`とProof公開鍵thumbprintの一致
- DPoP-bound TokenをBearerとして使用した場合の拒否

## 8. nonce・replay設計

Keycloak 26.7.3はDPoP nonceをサポートしないため、Authorization Server nonceは実装しない。制約を教材内に明記し、Resource Server nonceだけをGoで実装する。

- nonce要求はUIでON/OFF可能、既定はON
- 初回は`401`、`use_dpop_nonce`、`DPoP-Nonce`を返す
- Clientはnonceを含むProofを再生成してretryする
- 成功レスポンスで次回nonceを返す
- `iat`は過去5分、未来60秒まで許可する
- 使用済み`jti`を5分保持する
- replay keyには公開鍵thumbprintと`jti`を含める
- nonce、session、replay storeはinterface化し、初期実装はメモリとする

## 9. Session・CORS・CSRF

ローカルHTTP用session cookie:

- `HttpOnly`
- `SameSite=Lax`
- `Secure=false`
- 本番では`Secure=true`が必須

CORSは`http://localhost:5173`だけを許可する。

- Allow headers: `Authorization`, `DPoP`, `Content-Type`, CSRF用header
- Allow methods: `GET`, `POST`, `OPTIONS`
- Expose headers: `DPoP-Nonce`, `WWW-Authenticate`
- `Vary: Origin`
- 401/403にもCORS headerを付ける
- Public ClientからResource Serverへの通信ではcredentialsを送らない
- BFFへの通信ではcredentialsを含める

BFFの状態変更APIでは、厳密なOrigin検証とCSRF tokenの両方を要求する。

OAuth transactionは`state`をキーに複数保持する。認可トランザクションのTTLは5分、BFF sessionとtraceのTTLは30分とする。

## 10. Keycloak・Terraform

既存の`myrealm`内に次の3クライアントを作成する。

1. Public DPoP
2. Confidential DPoP
3. Confidential PAR + DPoP

共通設定:

- Authorization Code Flow
- PKCE S256
- `require_dpop_bound_tokens = true`
- code-to-DPoP binding enforcement
- audience `dpop-api`
- Access Token lifespan 約60秒

PAR Clientだけ`require.pushed.authorization.requests=true`を設定する。

PAR構成はRFC 9449 §10.1の次の方式を扱う。

1. PAR bodyの`dpop_jkt`
2. PAR requestの`DPoP` header
3. 両方を指定した場合の一致検証

## 11. 学習用trace

PublicとConfidentialで共通のイベントschemaを使用する。

- actor
- scenario
- protocol step
- sanitized request/response
- JWT header/payload
- JWK thumbprint
- `ath`
- `cnf.jkt`
- 検証結果
- 対応するRFC節
- timestamp

秘密鍵、client secret、Cookieは記録しない。Tokenは既定でマスクする。

## 12. 失敗系ラボ

- 異なるDPoP鍵
- Proof再利用
- 誤った`htm`
- 誤った`htu`
- 誤った`ath`
- 古い`iat`
- DPoP-bound TokenのBearer利用
- PAR body/headerの鍵不一致
- nonceなし
- 古いnonce

Resource ServerのHTTP応答はRFCに従い、詳細な学習情報はsanitized traceへ記録する。

## 13. 設定・secret管理

- `.env.example`には変数名と安全なサンプルだけを記載する。
- client secretとデモ利用者passwordをGit管理対象へ保存しない。
- client secretをFrontendのVite環境変数へ渡さない。
- Terraformのsecret outputは`sensitive`として扱う。
- 現在`mise.toml`とTerraformに存在する固定secret／passwordは実装タスクで環境変数へ移す。

## 14. テスト方針

- Go標準`testing`: DPoP生成・検証、Token検証、store、nonce、replay
- Vitest: FrontendのDPoP処理、状態管理、trace変換
- Playwright: 3シナリオ、Refresh、nonce retry、Logout、代表的失敗系
- Keycloak連携test: client設定、Token binding、PAR

Frontendには`jose`、Vitest、Playwrightが追加済みである。

## 15. 実装タスク

実装は次の順序で進める。

1. [設定・Keycloakクライアント](./01_configuration_and_keycloak.md)
2. [Backend構造化・JOSE移行](./02_backend_structure_and_jose.md)
3. [共通DPoP core](./03_dpop_core.md)
4. [Resource Server](./04_resource_server.md)
5. [Public Client](./05_public_client.md)
6. [Confidential Client](./06_confidential_client.md)
7. [PAR + DPoP](./07_par_dpop.md)
8. [学習UI・trace](./08_learning_ui_and_traces.md)
9. [失敗系ラボ](./09_negative_scenarios.md)
10. [統合テスト・ドキュメント](./10_integration_tests_and_documentation.md)

各タスクは前のタスクの完了を前提とする。ただし、Frontendだけで完結するUI骨格はBackendタスクと並行して進めてもよい。
