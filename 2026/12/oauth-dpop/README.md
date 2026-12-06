# OAuth DPoP サンプル — Go サーバー

このリポジトリには、OAuth クライアントとして動作する Go BFF と、DPoP 検証を行う Go Resource Server が含まれます。Keycloak を起動し、Terraform で Realm とクライアントを作成した後、2つの Go サーバーを個別に起動します。

## 必要なもの

- Go 1.27.1（`backend/go.mod` の指定に準拠）
- Docker Compose
- mise（`.env` の読み込みとツールのバージョン管理に使用）
- Terraform（Keycloak の初期設定に使用）

## 1. 環境変数を設定する

リポジトリのルートで実行します。

```sh
cp .env.example .env
```

`.env` 内の `replace-with-...` を、ローカル開発用の値に置き換えてください。少なくとも以下を設定します。

- `KC_BOOTSTRAP_ADMIN_USERNAME` / `KC_BOOTSTRAP_ADMIN_PASSWORD`: Keycloak の管理者
- `TF_VAR_keycloak_admin_username` / `TF_VAR_keycloak_admin_password`: Terraform が使用する管理者（上記と同じ値）
- `TF_VAR_confidential_client_secret`: Confidential クライアントのシークレット
- `TF_VAR_confidential_par_client_secret`: Confidential + PAR クライアントのシークレット
- `TF_VAR_demo_user_username` / `TF_VAR_demo_user_password`: 動作確認用ユーザー

`.env` は秘密情報を含むため、コミットしないでください。BFF 用の `KC_CONFIDENTIAL_CLIENT_SECRET` と `KC_CONFIDENTIAL_PAR_CLIENT_SECRET` には、それぞれ対応する `TF_VAR_..._client_secret` と同じ値を設定します。

## 2. Keycloak を起動して初期設定する

```sh
mise install
docker compose up -d keycloak
mise run tf:init
mise run tf:apply
```

Keycloak の起動後、Terraform が `myrealm` と OAuth クライアントを作成します。Terraform の処理が完了してから Go サーバーを起動してください。

## 3. Go サーバーを起動する

各サーバーを別々のターミナルで、リポジトリのルートから起動します。`mise.toml` に定義したタスクを使うと、`.env` の設定を読み込んで Go サーバーを実行できます。

Resource Server:

```sh
mise run back:resource-server
```

BFF（Confidential クライアント）:

```sh
mise run back:client-server
```

BFF（Confidential + PAR クライアント）を使う場合は、Confidential 用 BFF を停止してから、次のコマンドで起動します。

```sh
mise run back:client-server:par
```

BFF は同時に1つだけ起動してください。どちらのプロファイルも `localhost:8081` を使用します。Resource Server は `localhost:8082`、BFF は `localhost:8081` で待ち受けます。

## Go サーバーの設定

設定は環境変数から読み込みます。`.env.example` が設定項目の一覧です。

| 環境変数 | 用途 | 既定値 |
| --- | --- | --- |
| `OAUTH_PROFILE` | BFF のプロファイル: `confidential` または `confidential-par` | `confidential` |
| `KC_ISSUER_URL` | Keycloak の Issuer URL | `http://localhost:8080/realms/myrealm` |
| `KC_REALM` | `KC_ISSUER_URL` 未指定時の Realm 名 | `myrealm` |
| `KC_CONFIDENTIAL_CLIENT_ID` | Confidential クライアント ID | `myapp-confidential` |
| `KC_CONFIDENTIAL_CLIENT_SECRET` | Confidential クライアントのシークレット | なし（必須） |
| `KC_CONFIDENTIAL_PAR_CLIENT_ID` | Confidential + PAR クライアント ID | `myapp-confidential-par` |
| `KC_CONFIDENTIAL_PAR_CLIENT_SECRET` | Confidential + PAR クライアントのシークレット | なし（必須） |
| `BASE_URL` | BFF の公開 URL。コールバックはこの URL の `/callback` | `http://localhost:8081` |
| `RESOURCE_SERVER_URL` | BFF が呼び出す Resource Server のエンドポイント | `http://localhost:8082/users/me` |
| `RESOURCE_SERVER_ADDR` | Resource Server の待受アドレス | `:8082` |
| `RESOURCE_AUDIENCE` | アクセストークンに要求する audience | `dpop-api` |
| `RESOURCE_DPOP_NONCE_ENABLED` | Resource Server の DPoP nonce チャレンジを有効化 | `true` |

プロファイル別のクライアント ID が空の場合、コードに記載された既定 ID が使われます。シークレットは既定値がなく、選択したプロファイルに対応する環境変数が必要です。`.env` 以外で実行する場合も、同じ環境変数をプロセスに設定してください。

クライアント ID / シークレットなどを Keycloak や Terraform 側で変更した場合は、Go サーバー側の環境変数も一致させてください。シークレットを `VITE_*` の環境変数に設定しないでください。

## 動作確認とテスト

Resource Server のヘルスチェック:

```sh
curl -i http://localhost:8082/healthz
```

Go のテスト:

```sh
mise exec -- go -C backend test ./...
```

画面を含む起動手順、統合テスト、セキュリティ上の注意点は [`frontend/README.md`](frontend/README.md) を参照してください。
