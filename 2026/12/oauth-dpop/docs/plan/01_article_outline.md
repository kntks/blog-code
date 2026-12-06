# 11 RFC 9449 DPoP 学習記事の章立て

## 目的

`backend/oauth-dpop.md`を、RFC 9449の解説だけでなく、Keycloak・React・Goを使った実装と観測によってDPoPを理解する学習・検証記録として完成させる。

この記事では、次の3構成を同じ観点で比較する。

1. Public Client + DPoP
2. Confidential Client + DPoP
3. Confidential Client + PAR + DPoP

本書は記事本文ではなく、実装・検証・執筆を結び付けるための計画書である。記事本文とfrontmatterは、検証結果が得られてから更新する。

## 記事の基本方針

### 想定読者

- Authorization Code Flow、PKCE、Bearer Tokenを概念として理解している。
- DPoPを初めて学ぶ、または仕様と実装の対応を確認したい。
- ReactやGoの一般的な入門ではなく、OAuthの通信とセキュリティ特性を知りたい。

### 記事が答える問い

1. DPoPはBearer Tokenの何を改善するのか。
2. Public ClientとConfidential Clientでは、DPoPの扱いがどう変わるのか。
3. PARとDPoPを組み合わせると、認可コードをどのようにDPoP鍵へ結び付けられるのか。

### 記事の中心線

次の順序で、問題、仕組み、実装、観測、評価をつなげる。

```text
Bearer Tokenの課題
  -> sender-constrained tokenとしてのDPoP
  -> RFC 9449の処理と検証要件
  -> 3構成での実装
  -> 正常系と失敗系の観測
  -> 構成ごとの責任分界とDPoPの限界
```

### 記述ルール

- RFCの仕様は現在形で書く。
- 実行した操作と観測結果は過去形で書く。
- 実装前の予想と、検証済みの結果を混在させない。
- RFCの規範要件、Keycloakの挙動、今回の実装ポリシーを区別する。
- RFC本文は原則として自分の言葉で要約し、重要な規範文だけ短く引用する。
- 重要な要件にはRFC節番号と原典へのリンクを付ける。
- `MUST`、`SHOULD`、`OPTIONAL`などの規範語は、重要な箇所で英語表記を残す。
- 秘密鍵、Access Token、Refresh Token、client secret、Cookieは掲載しない。必要な値は短縮またはマスクする。
- `:::caution`は危険性や本番非推奨事項、`:::note`は製品制約や実装ポリシーなどの補足に使用する。

### 用語ルール

- 通常の文章では`DPoP`と表記する。識別子以外で`Dpop`や`dpop`と表記しない。
- DPoP Proofは署名されたJWTそのものを指す。そのJWTをHTTPの`DPoP`ヘッダーで送信する。
- `sender-constrained`は初出時に「送信者制約」と併記する。
- `Public Client`、`Confidential Client`は初出時に日本語と英語を併記する。
- claim、HTTP header、OAuth parameterはコード表記にする。
- Authorization Server、Resource Server、Clientの責務を明確に分ける。
- PAR自体はRFC 9126、PARとDPoPの連携はRFC 9449 §10.1として区別する。

### 記事タイトル案

`RFC 9449 DPoP でアクセストークンを送信者制約する（Keycloak・React・Goで試す）`

### excerpt案

> RFC 9449のDPoPをKeycloak・React・Goで検証します。Public Client、Confidential Client、PARを組み合わせた構成を比較し、Tokenと鍵のbinding、nonce、replay検知を正常系と失敗系から確認します。

## 章ごとの検証記録テンプレート

正常系と失敗系の検証は、可能な限り次の型で記録する。

1. 疑問
2. 仕様から予想される結果
3. 前提条件
4. 実行した操作
5. sanitized request / response
6. JWT header / payloadと関連する計算値
7. 観測結果
8. 対応するRFC節
9. 結果の解釈
10. 実装前の予想との差

## 記事の章立て

### 1. `## はじめに`

**目的**

Bearer Tokenが抱える課題からDPoPの必要性を導き、記事の問い、検証方法、対象範囲を読者へ示す。

**答える問い**

- なぜDPoPを検証するのか。
- この記事で何が分かるのか。
- どの範囲まで扱い、何を扱わないのか。

**記載内容**

1. Bearer Tokenは、原則としてTokenを所持する者が利用できること。
2. Access Tokenだけが漏えいした場合を、この記事の中心的な脅威として扱うこと。
3. DPoPはAccess Tokenをクライアントの鍵へ結び付けるsender-constrainingの仕組みであること。
4. 記事が答える3つの問い。
5. Keycloak・React・Goを使った3構成の検証概要。
6. Authorization Serverの自作や本番デプロイなど、対象外の範囲。

```md
:::caution
この検証では学習を目的としてlocalhost上のTLSを省略する。
RFC 9449を本番で使用する場合、DPoPはHTTPSと併用しなければならない。
この構成をそのまま本番利用してはならない。
:::
```

**必要な証拠・素材**

- 3構成を短く示す箇条書き。
- 完成後の学習UIを示す代表スクリーンショット1枚。本文完成時に必要性を再判断する。

**対応する仕様**

- RFC 9449 §1、§2、§3、§11.7
- RFC 6750



### 2. `## 成果物`

**目的**

記事で使用した完成コードへの導線だけを、既存記事と同じ形式で示す。

**記載内容**

```text
https://github.com/kntks/blog-code/tree/main/2026/09/oauth-dpop
```

**必要な証拠・素材**

- 公開前にURLが有効であることを確認する。

**対応する仕様**

- なし。

**対応する実装タスク**

- [10 統合テスト・ドキュメント](./10_integration_tests_and_documentation.md)

### 3. `## Bearer Tokenの課題`

**目的**

DPoPの構造へ入る前に、Tokenだけを盗んだ第三者が利用できるBearer Tokenの性質と、sender-constrainingが必要になる理由を説明する。

**答える問い**

- Bearer Tokenが漏えいすると、なぜ不正利用できるのか。
- audience制限とsender-constrainingは何が違うのか。
- DPoPが対象にするreplayは何か。

| 小見出し | 記載内容 | 必要な図・証拠 | 対応する仕様 |
|---|---|---|---|
| `### Authorization Code FlowとPKCEの復習` | Access Tokenがどこで発行され、どこへ提示されるかを追える最小限の復習に留める。 | 簡略シーケンス図 | RFC 6749、RFC 7636 |
| `### Bearer Tokenが持つ性質` | Tokenの所持が利用権限になることを説明する。 | `Authorization: Bearer`の短い例 | RFC 6750 |
| `### Tokenの漏えいとreplay` | Access Tokenだけが第三者へ漏えいしたケースを中心にする。`aud`は送信先を制限するが送信者を制約しないことを説明する。 | 正規Clientと攻撃者の概念図 | RFC 9449 §1、§2 |
| `### Sender-constrained Access Token` | Token利用時に対応する秘密鍵の保有を証明させる考え方を説明する。 | Bearerとの比較表 | RFC 9449 §2、§3 |

**対応する実装タスク**

### 4. `## DPoPとは`

**目的**

DPoP鍵、DPoP Proof、JWK Thumbprint、Access Tokenのbindingを一つのモデルとして説明する。

**答える問い**

- DPoP Proofは何を証明するのか。
- Access Tokenと公開鍵はどう結び付くのか。
- `cnf.jkt`と`ath`はそれぞれ何を結び付けるのか。

| 小見出し | 記載内容 | 必要な図・証拠 | 対応する仕様 |
|---|---|---|---|
| `### DPoP鍵ペア` | Clientが選択した非対称鍵と、秘密鍵によるproof署名を説明する。ES256限定は今回の実装ポリシーであり、RFC唯一のアルゴリズムではないことを明記する。 | 公開鍵・秘密鍵の責務図 | RFC 9449 §4、§11.6 |
| `### DPoP Proof` | DPoP ProofはJWTであり、HTTPの`DPoP`ヘッダーで送信することを説明する。認証やアクセス制御そのものではないことも示す。 | JOSE headerとpayloadのsanitized例 | RFC 9449 §4.1、§4.2 |
| `### JWK Thumbprint` | 公開JWKからthumbprintを計算し、鍵を識別する流れを説明する。 | JWKとthumbprintの対応例 | RFC 7638、RFC 9449 §6.1 |
| `### Access Tokenのcnf.jkt` | Authorization ServerがAccess Tokenへ`cnf.jkt`を設定する意味を説明する。 | Access Token payload | RFC 9449 §6、§6.1 |
| `### Resource Requestのath` | Access TokenのhashをProofへ含め、proofをそのTokenへ結び付けることを説明する。 | `ath`計算の入出力 | RFC 9449 §4.2、§7 |
| `### Bearer Tokenとの違い` | Tokenだけを所持する第三者と、Tokenと秘密鍵を持つClientの違いを整理する。 | 比較表 | RFC 9449 §2、§3、§7 |

**対応する実装タスク**

### 5. `## RFC 9449の処理フロー`

**目的**

RFCの章番号順ではなく、実際の通信順にDPoP ProofとToken bindingを説明する。

**答える問い**

- どのEndpointへDPoP Proofを送るのか。
- 送信先によって必要なclaimはどう変わるのか。
- 認可コード、Access Token、Refresh Tokenはどのように送信者制約されるのか。

**共通図**

Client、Authorization Server、Resource Server間の共通DPoPフローをMermaidの`sequenceDiagram`で示す。

| 小見出し | 記載内容 | 必要な証拠 | 対応する仕様 |
|---|---|---|---|
| `### Token EndpointへのDPoP Proof` | Token Requestの`DPoP`ヘッダー、`htm`、`htu`、`iat`、`jti`を説明する。 | Token Requestのsanitized headerとproof | RFC 9449 §5 |
| `### DPoP-bound Access Tokenの発行` | `token_type=DPoP`と`cnf.jkt`を説明する。 | Token ResponseとAccess Token payload | RFC 9449 §5、§6 |
| `### Resource Serverへのアクセス` | `Authorization: DPoP <access_token>`、DPoP Proof、`ath`を説明する。 | Resource Request | RFC 9449 §7、§7.1、§7.2、§7.3 |
| `### 認可コードとDPoP鍵のbinding` | 通常のAuthorization Requestでは任意の`dpop_jkt`を使えること、今回の検証ではbindingを必須化することを区別する。 | Authorization Request | RFC 9449 §10、§11.9 |
| `### PARとDPoP` | PAR自体は短く復習し、詳細は[PAR記事](/blog/2026/09/oauth-par/)へ委ねる。PAR bodyの`dpop_jkt`、PAR Requestの`DPoP`ヘッダー、両方を指定した場合の一致要件を説明する。 | 2方式のPAR Request | RFC 9126、RFC 9449 §10.1 |
| `### Refresh Token Request` | Public ClientのRefresh TokenはDPoP鍵へboundされる一方、Confidential ClientのRefresh Tokenはclient authenticationで送信者制約され、DPoP鍵へはboundされない違いを説明する。新しいDPoP-bound Access Tokenを得るToken RequestにはDPoP Proofが必要であることも示す。 | PublicとConfidentialの比較表 | RFC 9449 §5 |
| `### DPoP nonce` | OIDC nonce、Authorization Server DPoP nonce、Resource Server DPoP nonceを区別する。 | 3種類のnonce比較表 | RFC 9449 §8、§9 |
| `### replay検知` | `jti`、`iat`、nonceによるproof replay対策を説明する。許容時間は実装判断であることを明記する。 | 正常時と再利用時の比較 | RFC 9449 §11.1〜§11.3 |

**対応する実装タスク**

### 6. `## Keycloak・React・Goによる検証環境`

**目的**

読者が検証を再現できる範囲で、構成、バージョン、設定、起動方法を示す。

**答える問い**

- 各Actorはどのプロセスで動くのか。
- 3つのOAuth Clientはどう設定されるのか。
- 学習用途としてどの制約を受け入れているのか。

| 小見出し | 記載内容 | 必要な図・証拠 | 対応タスク |
|---|---|---|---|
| `### 全体構成` | React、Go Client Server、Go Resource Server、Keycloakの関係を示す。 | Mermaid構成図 | 01、02、04〜07 |
| `### 使用するソフトウェアとバージョン` | Keycloak 26.7.3、React、Vite、Go、Terraformなど、実際に検証したバージョンを示す。Keycloak 26.4でDPoPが正式サポートされたことは公式記事へリンクする。 | バージョン表 | 01、10 |
| `### Actorとport` | React `:5173`、Keycloak `:8080`、Go Client Server `:8081`、Resource Server `:8082`を示す。 | URL表 | 01、04〜07 |
| `### TLSを省略する学習上の制約` | localhostでのみHTTPを使用し、本番ではHTTPS必須であることを`:::caution`で明示する。 | 注意書き | 01、10 |
| `### KeycloakとOAuth Client` | `myrealm`、3クライアント、PKCE、DPoP binding、audience、Token lifespan、PAR必須化を説明する。 | Terraformの要点と設定表 | 01 |
| `### 環境変数` | secretをFrontendへ渡さないこと、安全なサンプルだけを示す。 | `.env.example`の抜粋 | 01、10 |
| `### 起動手順` | Keycloak、Terraform、Frontend、2つのGoプロセスを起動する。ツール自体のインストール方法は公式資料へ委ねる。 | コマンド | 01、02、04〜07、10 |
| `### 動作確認` | 各health check、Discovery、画面表示など、検証開始前の確認を示す。 | 確認コマンドと期待結果 | 01、04、10 |

```md
:::note
Keycloak 26.7.3はDPoP nonceをサポートしないため、Authorization Server nonceは実装しない。
この記事ではGo Resource ServerによるResource Server nonceを検証する。
:::
```

**対応する仕様**

- RFC 9449 §2、§8、§9、§11.7

### 7. `## 共通DPoP実装`

**目的**

Reactの`jose`とGoの`lestrrat-go/jwx/v3`が、ライブラリAPIは異なっても同じRFC上の値を生成・検証していることを説明する。

**答える問い**

- Proofの生成と検証には何が必要か。
- Access Token、request、鍵をどの値で結び付けるのか。
- nonceとreplayをどこで管理するのか。

| 小見出し | 記載内容 | 必要なコード・証拠 | 対応する仕様・タスク |
|---|---|---|---|
| `### ES256鍵と公開JWK` | ReactではWeb Cryptoのnon-extractableな秘密鍵、Goではsession単位の鍵を扱う。ES256限定は実装ポリシーと明記する。 | ReactとGoのコード抜粋 | RFC 9449 §4、§11.6 / 03、05、06 |
| `### JWK Thumbprintの計算` | 同じ公開JWKから同じthumbprintが得られることを示す。 | 入力JWKと短縮した結果 | RFC 7638、RFC 9449 §6.1 / 03 |
| `### DPoP Proofの生成` | `typ`、`alg`、`jwk`、`jti`、`htm`、`htu`、`iat`と、必要に応じた`ath`、`nonce`を設定する。 | ReactとGoの対比コード | RFC 9449 §4.2 / 03、05、06 |
| `### athの計算` | Access Token bytesのhashとBase64url encodingを説明する。 | 計算コードと結果 | RFC 9449 §4.2 / 03 |
| `### htuの構築と正規化` | queryとfragmentを除外する。syntax-based／scheme-based normalizationは`SHOULD`でありMUSTではないことを明記する。 | 正規化前後の例 | RFC 9449 §4.3 / 03、04 |
| `### Resource Serverの検証処理` | Token、proof、request binding、鍵bindingを検証するパイプラインを示す。 | 検証フロー図とGoコード | RFC 9449 §4.3、§6、§7 / 04 |
| `### nonceとreplay store` | interface化したnonce、replay store、`jti`保持、`iat`許容範囲を説明する。過去5分・未来60秒・保持5分は実装ポリシーと明記する。 | storeのinterfaceと状態遷移 | RFC 9449 §9、§11.1〜§11.3 / 03、04 |
| `### 学習用trace` | actor、scenario、request、response、JWT、thumbprint、検証結果、RFC節を共通schemaで記録する。 | trace schemaとUI例 | 08 |

**Resource Serverの検証パイプライン案**

1. `Authorization: DPoP`を確認する。
2. Access Tokenの署名、`iss`、`aud`、`exp`を検証する。
3. Proofの`typ`、`alg`、`jwk`、署名を検証する。
4. `htm`、`htu`、`iat`、`jti`、`ath`を検証する。
5. Proofの公開鍵thumbprintとAccess Tokenの`cnf.jkt`を比較する。
6. nonceを検証する。
7. replay storeへ`jti`を記録する。

実装時には、情報漏えいを避けるエラー応答と、失敗したrequestをreplay storeへ記録するタイミングを含め、最終的な順序をテストで確定する。

### 8. `## Public Client + DPoP`

**目的**

ブラウザ自身がOAuth ClientとしてDPoP鍵とTokenを管理し、KeycloakとResource Serverへ直接requestを送る構成を検証する。

**答える問い**

- client secretを持てないSPAで、誰がProofを生成するのか。
- ブラウザでは鍵とTokenをどこへ保存するのか。
- Public ClientのRefresh Tokenはどのように鍵へboundされるのか。

| 小見出し | 記載内容・必要な証拠 | 対応する仕様・タスク |
|---|---|---|
| `### この構成で確かめること` | Public ClientでAccess Tokenだけが漏えいした場合の利用抑止を仮説として示す。 | RFC 9449 §2、§5 / 05 |
| `### 通信シーケンス` | Browser、Keycloak、Resource Server間のMermaid図。 | RFC 9449 §5、§7、§10 / 05 |
| `### 鍵とTokenの保管場所` | non-extractableな`CryptoKey`、IndexedDB、Tokenはメモリ、OAuth transactionは`sessionStorage`、reload後は再ログイン、logout時は破棄。XSSを完全に防ぐ設計とは書かない。 | RFC 9449 §11.4 / 05 |
| `### Keycloak設定` | Public Client、PKCE S256、DPoP-bound Token、code-to-DPoP binding、audienceを示す。 | Terraformの差分 / 01、05 |
| `### ReactによるDPoP実装` | `jose`とWeb Cryptoを使う要点だけを掲載する。React自体の入門にはしない。 | コードとtrace / 03、05、08 |
| `### 正常系を検証する` | Login、Token交換、Resource Request、nonce retryを実行する。 | sanitized通信ログ、JWT、UI screenshot / 05、08 |
| `### Refresh Tokenを検証する` | 同じDPoP鍵が必要になることを正常系と鍵不一致で確認する。 | Token Requestと結果 / RFC 9449 §5 / 05、09 |
| `### 観測結果` | thumbprint、`cnf.jkt`、`ath`、nonceの対応を記録する。 | 定型検証記録 / 05、08 |
| `### RFCとの対応` | 観測した挙動と§5、§6、§7、§9、§10を対応付ける。 | 対応表 / 05、10 |

### 9. `## Confidential Client + DPoP`

**目的**

GoがConfidential Clientとしてclient authentication、Token、DPoP鍵を管理し、ブラウザへ秘密情報を返さない構成を検証する。

**答える問い**

- Public Clientと比べ、Proofを生成する主体と秘密情報の境界はどう変わるのか。
- client authenticationとDPoPはどのように併用されるのか。
- Confidential ClientのRefresh Tokenはどう送信者制約されるのか。

| 小見出し | 記載内容・必要な証拠 | 対応する仕様・タスク |
|---|---|---|
| `### この構成で確かめること` | client authenticationとDPoPが別の責務を持つことを仮説として示す。 | RFC 9449 §3、§5 / 06 |
| `### 通信シーケンス` | Browser、Go Client Server、Keycloak、Resource Server間のMermaid図。 | RFC 9449 §5、§7、§10 / 06 |
| `### ブラウザとGoの責任分界` | Token、client secret、DPoP秘密鍵をブラウザへ返さず、opaque session cookieとCSRF tokenだけを渡す。 | 境界図 / 06 |
| `### 鍵とTokenの保管場所` | Go session単位の鍵とToken、session TTL、logout時の破棄を説明する。 | session構造の要点 / 06 |
| `### Keycloak設定` | `client_secret_basic`、PKCE S256、DPoP-bound Token、code-to-DPoP bindingを示す。 | Terraformの差分 / 01、06 |
| `### GoによるDPoP実装` | GoがToken RequestとResource RequestのProofを生成する処理を示す。cookie、CORS、CSRFは設計要点に留める。 | コードとtrace / 03、06、08 |
| `### 正常系を検証する` | Login、Token交換、Resource Request、nonce retryを実行する。 | sanitized通信ログ、JWT、UI screenshot / 06、08 |
| `### Refresh Tokenを検証する` | Refresh Token自体はclient authenticationで送信者制約され、DPoP鍵へはboundされない違いを確認する。DPoP-bound Access Tokenを得るRequestにはProofが必要であることを示す。 | Token Requestと結果 / RFC 9449 §5 / 06、09 |
| `### 観測結果` | client authentication、thumbprint、`cnf.jkt`、`ath`、nonceの対応を記録する。 | 定型検証記録 / 06、08 |
| `### RFCとの対応` | 観測した挙動と§5、§6、§7、§9、§10を対応付ける。 | 対応表 / 06、10 |

### 10. `## Confidential Client + PAR + DPoP`

**目的**

PARとDPoPを組み合わせたときの認可コードbindingを、RFC 9449 §10.1の2方式と不一致ケースから検証する。

**答える問い**

- PAR RequestではDPoP鍵をどのようにAuthorization Serverへ伝えるのか。
- bodyとheaderを同時に使う場合、何を一致させる必要があるのか。
- PARを使わないConfidential Clientと何が変わるのか。

| 小見出し | 記載内容・必要な証拠 | 対応する仕様・タスク |
|---|---|---|
| `### この構成で確かめること` | PARとDPoPを組み合わせた認可コードbindingを仮説として示す。 | RFC 9449 §10.1 / 07 |
| `### PARの復習` | PARを短く説明し、詳細は[既存PAR記事](/blog/2026/09/oauth-par/)へリンクする。 | RFC 9126 / 07 |
| `### 通信シーケンス` | Browser、Go Client Server、PAR Endpoint、Authorization Endpoint、Token Endpoint、Resource Serverを含むMermaid図。 | RFC 9449 §10.1 / 07 |
| `### Keycloak設定` | Confidential Client設定に加え、PAR必須化を示す。 | Terraformの差分 / 01、07 |
| `### PAR bodyのdpop_jkt` | body parameterでthumbprintを伝えるRequestと結果を示す。 | sanitized PAR Request / RFC 9449 §10.1 / 07 |
| `### PAR RequestのDPoP header` | PAR Endpoint向けProofを送る方式と必要claimを示す。 | sanitized PAR RequestとProof / RFC 9449 §10.1 / 07 |
| `### bodyとheaderの鍵一致` | 両方を指定した場合に同じ鍵を表す必要があることを説明する。 | 一致するRequest / RFC 9449 §10.1 / 07 |
| `### 正常系を検証する` | 2方式のLoginからResource Requestまでを実行する。 | request、response、JWT、UI screenshot / 07、08 |
| `### Refresh Tokenを検証する` | Confidential Clientと同じRefresh Tokenの性質を確認する。 | Token Requestと結果 / RFC 9449 §5 / 07 |
| `### 観測結果` | PAR時、Token発行時、Resource Request時の鍵bindingを追跡する。 | 定型検証記録 / 07、08 |
| `### RFCとの対応` | 観測した挙動と§5、§6、§7、§10.1を対応付ける。 | 対応表 / 07、10 |

### 11. `## 3構成を比較する`

**目的**

同じDPoPを利用していても、秘密情報を持つ場所、Proofを生成する主体、Refresh Tokenの性質が異なることを比較する。

**答える問い**

- 3構成で共通するDPoPの処理は何か。
- Client種別とPARによって、責務はどう変わるのか。
- 各構成を選ぶとき、どの境界を考える必要があるのか。

**比較表の列**

- OAuth Clientの実行場所
- client authentication
- DPoP秘密鍵の保管場所
- Access TokenとRefresh Tokenの保管場所
- Proofを生成する主体
- 認可コードbinding
- PAR
- Refresh Tokenのsender-constraining
- ブラウザへ露出する情報
- 実装上の責任範囲

**小見出し**

- `### Client認証と通信主体`
- `### 鍵とTokenの保管場所`
- `### 認可コードbinding`
- `### Refresh Tokenのsender-constraining`
- `### 実装上の責任範囲`

**必要な証拠・素材**

- 実装前の設計比較ではなく、3構成で観測した結果を反映した最終比較表。
- 表から読み取れる相違点の短い考察。

**対応する仕様**

- RFC 9449 §3、§5、§6、§7、§10、§10.1

**対応する実装タスク**


### 12. `## 自動テスト`

**目的**

DPoPの暗号処理、状態管理、UI、Keycloakを含むフローを、どのテスト層で保証するかを説明する。

**答える問い**

- 単体テストと統合テストは、それぞれ何を確認するのか。
- 失敗系を自動化することで何を再現可能にするのか。

| 小見出し | 記載内容・必要な証拠 | 対応タスク |
|---|---|---|
| `### Goの単体テスト` | Proof生成・検証、Token検証、thumbprint、`ath`、store、nonce、replayを扱う。代表的なテスト名と実行結果を示す。 | 03、04、10 |
| `### Vitest` | FrontendのDPoP処理、状態管理、trace変換を扱う。 | 05、08、10 |
| `### Playwright` | 3シナリオ、Refresh、nonce retry、Logout、代表的失敗系を扱う。 | 05〜10 |
| `### Keycloakとの統合テスト` | client設定、Token binding、PAR、Resource Serverへのアクセスを扱う。 | 01、04〜07、10 |

**対応する仕様**

- 各テストが対象にするRFC節をテスト名または表で示す。

### 13. `## 失敗系ラボ`

**目的**

正常系だけでは見えないDPoPの検証境界を、意図的に不正なProofやTokenを送って観察する。

**答える問い**

- どの不正が、どの検証段階で拒否されるのか。
- HTTP応答と学習用traceでは、どこまで違いを観測できるのか。
- nonce challengeからのretryでは、なぜ新しいProofが必要なのか。

| 小見出し | 記載内容 | 詳細度 | 対応する仕様・タスク |
|---|---|---|---|
| `### 検証方法` | 「攻撃または誤り、期待結果、操作、応答、trace、RFC節」の読み方を説明する。 | 詳細 | 09 |
| `### 異なるDPoP鍵` | Access Tokenの`cnf.jkt`と異なる鍵で署名したProofを送る。 | 詳細 | RFC 9449 §4.3、§6、§7 / 09 |
| `### DPoP Proofのreplay` | 同一Proofを再利用し、`jti`による拒否を確認する。 | 詳細 | RFC 9449 §11.1 / 09 |
| `### htm・htu・ath・iatの不一致` | 各不一致と期限外Proofを個別に実行し、結果表へまとめる。代表的な1ケースだけログを詳しく示す。 | 一覧中心 | RFC 9449 §4.3、§7 / 09 |
| `### DPoP-bound TokenのBearer利用` | `Authorization: Bearer`によるdowngradeを拒否することを確認する。 | 詳細 | RFC 9449 §7.2 / 09 |
| `### nonce challenge` | nonceなし、古いnonce、`401 use_dpop_nonce`、新しいProofによるretryを確認する。 | 詳細 | RFC 9449 §9、§11.3 / 04、09 |
| `### PAR bodyとheaderの鍵不一致` | bodyの`dpop_jkt`とProofの鍵が異なるPAR Requestを確認する。 | 詳細 | RFC 9449 §10.1 / 07、09 |
| `### 検証結果の一覧` | 原因別に全ケースの期待結果と実測結果をまとめる。 | 一覧 | 09、10 |

**分類方法**

1. 鍵binding: 異なる鍵、PAR body/header不一致
2. Request binding: `htm`、`htu`、`ath`
3. Freshness: `iat`、`jti` replay、nonce
4. Token利用方式: DPoP-bound TokenのBearer利用

### 14. `## DPoPが防ぐこと・防がないこと`

**目的**

検証結果を基に、DPoPの有効範囲と限界を過不足なく整理する。

**答える問い**

- DPoPはどのToken replayを抑止できるのか。
- DPoPだけでは防げないものは何か。
- TLS、認証、認可とはどのような関係か。

| 小見出し | 記載内容 | 対応する仕様 |
|---|---|---|
| `### Access Tokenだけが漏えいした場合` | 対応する秘密鍵なしでは有効なProofを作れないことを、失敗系の結果から説明する。 | RFC 9449 §2、§3 |
| `### Endpointをまたぐreplay` | `htu`、`htm`、`ath`により別requestへのProof再利用を制限することを説明する。 | RFC 9449 §4、§7 |
| `### Tokenと秘密鍵の両方が漏えいした場合` | DPoPでは防げない境界として明記する。 | RFC 9449 §11.4、§11.8 |
| `### XSSと同一実行環境の悪意あるコード` | non-extractable鍵でも、同じ実行環境から署名操作を悪用され得ることを説明する。 | RFC 9449 §11.4 |
| `### DPoPは認証・認可ではない` | Proofの検証だけではアクセス許可を判断できないことを説明する。 | RFC 9449 §4 |
| `### DPoPはTLSの代替ではない` | DPoPはHTTPSと併用する必要があることを再掲する。 | RFC 9449 §2、§11.7 |

**必要な証拠・素材**

- 失敗系ラボの結果へのリンク。
- 「防ぐ／条件付きで抑止する／防がない」の3列で整理した表。

**対応する実装タスク**

### 15. `## まとめ`

**目的**

冒頭で提示した3つの問いへ回答し、構成選択の観点とDPoPの限界を短く再整理する。

**記載内容**

1. DPoPは、Access Tokenだけを盗んだ第三者による利用を、対応する秘密鍵の保有証明によって抑止する。
2. Public Clientではブラウザが、Confidential ClientではGoが鍵とTokenを管理する。
3. PARではRFC 9449 §10.1の方式により、認可コードをDPoP鍵へ結び付けられる。
4. DPoPはTLS、Client認証、ユーザー認証、認可判断の代替ではない。
5. 実装では鍵管理、Proofのrequest binding、nonce、replay store、エラー処理まで必要になる。

結論は実装前の断定ではなく、3構成と失敗系で得た観測結果を根拠として完成させる。

**対応する実装タスク**


### 16. `## 参考`

**目的**

記事の仕様上の根拠と、詳細を委ねた既存記事を一覧化する。

**掲載候補**

- [RFC 9449: OAuth 2.0 Demonstrating Proof of Possession (DPoP)](https://www.rfc-editor.org/rfc/rfc9449.html)
- [RFC 6750: The OAuth 2.0 Authorization Framework: Bearer Token Usage](https://www.rfc-editor.org/rfc/rfc6750.html)
- [RFC 7636: Proof Key for Code Exchange by OAuth Public Clients](https://www.rfc-editor.org/rfc/rfc7636.html)
- [RFC 7638: JSON Web Key (JWK) Thumbprint](https://www.rfc-editor.org/rfc/rfc7638.html)
- [RFC 9126: OAuth 2.0 Pushed Authorization Requests](https://www.rfc-editor.org/rfc/rfc9126.html)
- [OpenID Connect Core 1.0](https://openid.net/specs/openid-connect-core-1_0.html)
- [Official Support for DPoP in Keycloak 26.4](https://www.keycloak.org/2025/10/dpop-support-26-4)
- [RFC 9126のPARをKeycloakで試した記事](/blog/2026/09/oauth-par/)

実際に本文で参照した資料だけを最終的な参考一覧へ残す。

## 実装タスクと記事章の対応

| 実装タスク | 主に材料を提供する記事章 |
|---|---|
| [01 設定・Keycloakクライアント](./01_configuration_and_keycloak.md) | はじめに、検証環境、3つのシナリオのKeycloak設定 |
| [02 Backend構造化・JOSE移行](./02_backend_structure_and_jose.md) | 検証環境、共通DPoP実装、Confidential Client |
| [03 共通DPoP core](./03_dpop_core.md) | DPoPとは、RFC 9449の処理フロー、共通DPoP実装 |
| [04 Resource Server](./04_resource_server.md) | RFC 9449の処理フロー、共通DPoP実装、nonce、失敗系ラボ |
| [05 Public Client](./05_public_client.md) | Public Client + DPoP、3構成比較 |
| [06 Confidential Client](./06_confidential_client.md) | Confidential Client + DPoP、3構成比較 |
| [07 Confidential Client + PAR + DPoP](./07_par_dpop.md) | Confidential Client + PAR + DPoP、3構成比較 |
| [08 学習UI・trace](./08_learning_ui_and_traces.md) | 共通DPoP実装、各シナリオの観測結果 |
| [09 失敗系ラボ](./09_negative_scenarios.md) | 失敗系ラボ、DPoPが防ぐこと・防がないこと |
| [10 統合テスト・ドキュメント](./10_integration_tests_and_documentation.md) | 自動テスト、まとめ、公開前確認 |

## 実装時の記事素材チェックリスト

各タスクの完了時に、記事へ必要な素材を同時に保存する。未確認の事項を記事本文で断定しない。

### 共通

- [ ] 使用したソフトウェアとバージョンを記録した。
- [ ] 実行コマンドと必要な環境変数名を記録した。
- [ ] request / responseからToken、secret、Cookie、個人情報を除去した。
- [ ] JWTはheaderとpayloadだけを掲載用に保存した。
- [ ] 公開JWK、thumbprint、`cnf.jkt`、`ath`の対応を追跡できるようにした。
- [ ] 観測結果に対応するRFC節を記録した。
- [ ] 実装前の予想と異なる挙動を記録した。
- [ ] RFC要件、Keycloak固有挙動、実装ポリシーを分類した。

### 図とスクリーンショット

- [ ] 全体構成図を作成した。
- [ ] 共通DPoPフロー図を作成した。
- [ ] Public Clientのシーケンス図を作成した。
- [ ] Confidential Clientのシーケンス図を作成した。
- [ ] Confidential Client + PARのシーケンス図を作成した。
- [ ] 各シナリオの正常系traceを示すスクリーンショットを保存した。
- [ ] 代表的な失敗系traceのスクリーンショットを保存した。

### Public Client

- [ ] non-extractableなDPoP鍵の生成を確認した。
- [ ] IndexedDB、メモリ、`sessionStorage`の状態を確認した。
- [ ] Token Endpointへ送ったProofを保存した。
- [ ] Resource Serverへ送ったProofを保存した。
- [ ] Resource Server nonceによるretryを保存した。
- [ ] Refresh成功と異なる鍵による失敗を保存した。
- [ ] reload後とlogout後の状態を確認した。

### Confidential Client

- [ ] ブラウザへToken、client secret、DPoP秘密鍵が返らないことを確認した。
- [ ] `client_secret_basic`とDPoP Proofを併用したToken Requestを保存した。
- [ ] Goが生成したResource RequestのProofを保存した。
- [ ] session、Origin、CSRFの境界を確認した。
- [ ] Confidential ClientのRefresh Tokenの挙動を確認した。

### PAR + DPoP

- [ ] bodyの`dpop_jkt`を使ったPAR Requestを保存した。
- [ ] `DPoP`ヘッダーを使ったPAR Requestを保存した。
- [ ] bodyとheaderが同じ鍵を示す成功例を保存した。
- [ ] bodyとheaderが異なる鍵を示す失敗例を保存した。
- [ ] 発行された認可コードからAccess Tokenまで同じ鍵bindingを追跡した。

### Resource Serverと失敗系

- [ ] 正しいProofでの成功結果を保存した。
- [ ] 異なる鍵による拒否結果を保存した。
- [ ] 同一Proofのreplay拒否結果を保存した。
- [ ] `htm`、`htu`、`ath`、`iat`の各失敗結果を保存した。
- [ ] DPoP-bound TokenをBearerとして使った拒否結果を保存した。
- [ ] nonceなし、古いnonce、nonce retryの結果を保存した。
- [ ] HTTP応答とsanitized traceの情報量の違いを確認した。

### 自動テストと公開前確認

- [ ] Go testの結果を保存した。
- [ ] Vitestの結果を保存した。
- [ ] Playwrightの結果を保存した。
- [ ] Keycloakを含む統合テストの結果を保存した。
- [ ] 成果物URLが有効であることを確認した。
- [ ] `/blog/2026/09/oauth-par/`へのリンクを確認した。
- [ ] TLS省略の`:::caution`が「はじめに」と「検証環境」にあることを確認した。
- [ ] KeycloakのAuthorization Server nonce未対応を`:::note`で説明した。
- [ ] 冒頭の3つの問いへ「まとめ」で回答した。

## 現在の記事メモを統合するときの注意

`backend/oauth-dpop.md`の`## 以下はメモ`以降は削除せず、記事執筆時の材料として使用する。ただし、そのまま転記せず、次を修正する。

- `sender-containded`を`sender-constrained`へ修正する。
- `Dpop`、`dpop`の表記を`DPoP`へ統一する。
- DPoP ProofとHTTPの`DPoP`ヘッダーを区別する。
- DPoPの対象をPublic Clientだけに限定しない。
- audience制限とsender-constrainingを代替関係として説明しない。
- URL normalizationは`SHOULD`であることを保つ。
- 通常のAuthorization RequestへDPoP Proofを付けるように説明しない。
- `dpop_jkt`はRFC上`OPTIONAL`で、今回の検証ではbindingを必須化することを区別する。
- Public ClientとConfidential ClientのRefresh Tokenのbindingを区別する。
- `iat`の許容時間とES256限定は今回の実装ポリシーとして説明する。
- OIDC nonce、Authorization Server DPoP nonce、Resource Server DPoP nonceを区別する。
- localhostでのTLS省略を、学習目的の意図的な制約として明記する。
- `dpop-api`はRFCで定義されたscopeではなく、今回のResource Server向けaudienceとして説明する。

## 完了条件

- 記事の全見出しに、目的、問い、記載内容、必要な証拠、RFC対応、実装タスク対応が定義されている。
- `00_design.md`と01〜10の実装タスクが、記事のどこへ材料を提供するか追跡できる。
- 実装中に収集する記事素材がチェックリスト化されている。
- RFC要件、Keycloak固有挙動、今回の実装ポリシーを区別できる。
- 未検証事項を記事本文で断定しない運用が定義されている。
- `backend/oauth-dpop.md`とfrontmatterは、この計画作成時点では変更されていない。
