## Confidential Client デモ動画の再生成

### 前提条件

**実行環境**
- Node.js 22 以降
- pnpm 12 系
- `ffprobe`

**事前起動しておくサービス**
1. `../../README.md` の手順に従い、以下を起動します。
   - Keycloak
   - Confidential 用 BFF（PAR なし）
   - Resource Server（`nonce challenge` は既定どおり有効のままにします）
2. `oauth-dpop/` ディレクトリでフロントエンドの開発サーバーを起動します。
   ```bash
   mise run front:dev
   ```


### 生成手順

このディレクトリ（README のあるディレクトリ）で以下を順に実行します。

```bash
# 1. 依存関係のインストールとブラウザの準備（初回のみ）
pnpm install --frozen-lockfile
pnpm exec playwright install chromium --only-shell

# 2. デモ操作の録画と動画のレンダリング
pnpm record
pnpm render
```

> [!NOTE]
> **ブラウザをダウンロードできない環境の場合**
> Remotion は Playwright とは別にレンダリング用のブラウザを起動します。自動ダウンロードができない環境では、手元の Chrome Headless Shell を以下のように指定してください。
> ```bash
> CHROME_EXECUTABLE=/path/to/chrome-headless-shell pnpm record
> pnpm render --browser-executable=/path/to/chrome-headless-shell
> 
> ```
> 
> 


### 録画仕様・調整方法

* **認証情報**: `../../.env` 内の `TF_VAR_demo_user_username` と `TF_VAR_demo_user_password` を使用します（同名の環境変数でも上書き可能です）。
* **録画範囲**: Keycloak からのリダイレクト後、認証済み画面が表示された時点から録画が始まります。パスワード入力や callback の様子は映りません。
* **素材とタイムラインの編集**:
* `capture/browser.webm`: 録画素材
* `capture/timeline.json`: クリック位置・字幕・ズームの指定
* `pnpm studio`: タイムラインや仕上がりのプレビュー




### 確認と配置

生成された `out/keycloak-confidential-demo.webm` を再生して問題ないことを確認したうえで、完成品のみを Astro 側へコピーします（既存の埋め込み URL は変更しません）。

```bash
cp out/keycloak-confidential-demo.webm \
  ../../../../astro-blog/public/draft/oauth-dpop-confidential-par/keycloak-confidential-demo.webm

```
