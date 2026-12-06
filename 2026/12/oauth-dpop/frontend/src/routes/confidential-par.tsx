/* oxlint-disable react/only-export-components -- TanStack file routes require exporting Route beside the page component. */
import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { BffRequestError } from "../features/confidential/client";
import {
  beginConfidentialPARLogin,
  loadConfidentialPARSession,
  logoutConfidentialPARSession,
  refreshConfidentialPARSession,
  requestConfidentialPARResource,
  runConfidentialPARFailureLab,
  type ConfidentialPARResource,
  type ConfidentialPARSession,
  type PARBindingMode,
} from "../features/confidential-par/client";

import { FailureLab } from "../components/FailureLab";
import { LearningControls } from "../components/LearningControls";
import { TraceTimeline } from "../components/TraceTimeline";
import styles from "../components/Learning.module.css";
import { displayText } from "../components/display-text";

export const Route = createFileRoute("/confidential-par")({ component: ConfidentialPARPage });

function ConfidentialPARPage() {
  const [session, setSession] = useState<ConfidentialPARSession | null>(null);
  const [bindingMode, setBindingMode] = useState<PARBindingMode>("both");
  const [simulateMismatch, setSimulateMismatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    new URLSearchParams(window.location.search).get("auth") === "failed"
      ? "PARログインを完了できませんでした。選択した鍵の紐づけ方式を確認し、もう一度お試しください。"
      : null,
  );
  const [notice, setNotice] = useState<string | null>(() => {
    const result = new URLSearchParams(window.location.search).get("auth");
    return result === "success"
      ? "PAR認可が完了しました。BFFが紐づけたDPoP鍵を使って認可コードを交換しました。"
      : null;
  });
  const [resource, setResource] = useState<ConfidentialPARResource | null>(null);

  useEffect(() => {
    const current = new URL(window.location.href);
    if (current.searchParams.has("auth")) {
      current.searchParams.delete("auth");
      window.history.replaceState({}, "", current);
    }
    let active = true;
    void loadConfidentialPARSession()
      .then((value) => {
        if (active) setSession(value);
      })
      .catch((cause: unknown) => {
        if (active) setError(errorMessage(cause));
      });
    return () => {
      active = false;
    };
  }, []);

  const run = async <T,>(action: () => Promise<T>, onSuccess: (value: T) => void): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      onSuccess(await action());
    } catch (cause) {
      setError(errorMessage(cause));
      if (cause instanceof BffRequestError && (cause.status === 401 || cause.status === 403)) {
        setSession(null);
        setResource(null);
        try {
          setSession(await loadConfidentialPARSession());
        } catch (recoveryError) {
          setError(errorMessage(recoveryError));
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const login = (): void => {
    void run(
      () => beginConfidentialPARLogin(bindingMode, simulateMismatch),
      ({ authorizationUrl }) => window.location.assign(authorizationUrl),
    );
  };

  const refresh = (): void => {
    void run(refreshConfidentialPARSession, setSession);
  };

  const callResource = (): void => {
    void run(requestConfidentialPARResource, setResource);
  };

  const logout = (): void => {
    void run(
      async () => {
        await logoutConfidentialPARSession();
        setSession(null);
        setResource(null);
        return loadConfidentialPARSession();
      },
      (nextSession) => {
        setSession(nextSession);
        setResource(null);
        setNotice("ローカルのBFFセッションを終了しました。");
      },
    );
  };

  return (
    <main className={styles.page}>
      <header className={styles.header}>
        <p className={styles.eyebrow}>Confidential Client · PAR + DPoP</p>
        <h1>PARによる認可リクエスト</h1>
        <p className={styles.muted}>
          Go BFFはclient_secret_basicを使い、認可リクエストを必ずPARへ送信します。
          OAuthトークンとDPoP秘密鍵はサーバーに保持します。ブラウザーが受け取るのは、内容を読み取れない
          HttpOnlyセッションCookieとメモリ内のCSRFトークンだけです。このlocalhost
          HTTPデモは学習専用です。本番環境ではHTTPSが必要です。
        </p>
      </header>

      <section aria-labelledby="par-mode-heading" className={styles.card}>
        <h2 id="par-mode-heading">DPoP鍵の紐づけ方式</h2>
        <label className={styles.field}>
          <span>認可コードとセッション鍵を紐づける方法</span>
          <select
            aria-label="PARのDPoP鍵の紐づけ方式"
            value={bindingMode}
            disabled={busy}
            onChange={(event) => {
              const nextMode = event.currentTarget.value as PARBindingMode;
              setBindingMode(nextMode);
              if (nextMode !== "both") setSimulateMismatch(false);
            }}
          >
            <option value="body">PARボディのdpop_jkt</option>
            <option value="header">PARのDPoP Proofヘッダー</option>
            <option value="both">ボディとDPoP Proofヘッダーの両方</option>
          </select>
        </label>
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={simulateMismatch}
            disabled={bindingMode !== "both" || busy}
            onChange={(event) => setSimulateMismatch(event.currentTarget.checked)}
          />
          <span>サーバーで生成した別の鍵をPAR Proofに使い、鍵の不一致を再現する。</span>
        </label>
        <p className={styles.small}>
          両方を使う場合は、同じ公開鍵を指定する必要があります。不一致ならPARリクエストの送信前に拒否します。
          鍵のデータとサムプリントはブラウザーに返しません。
        </p>
      </section>

      <section aria-labelledby="par-session-heading" className={styles.card} aria-busy={busy}>
        <h2 id="par-session-heading">BFFセッション</h2>
        {session === null ? (
          error ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void run(loadConfidentialPARSession, setSession)}
            >
              接続を再試行
            </button>
          ) : (
            <p role="status">クライアントサーバーに接続しています…</p>
          )
        ) : session.authenticated ? (
          <div className={styles.stack}>
            <p>認証済みです。OAuthトークンとDPoP秘密鍵はGoサーバーが保持しています。</p>
            {session.accessTokenExpiresAt && (
              <p>
                アクセストークンの有効期限:{" "}
                {new Date(session.accessTokenExpiresAt).toLocaleTimeString()}
              </p>
            )}
            <div className={styles.actions}>
              <button type="button" disabled={busy} onClick={refresh}>
                トークンを更新
              </button>
              <button type="button" disabled={busy} onClick={callResource}>
                保護されたリソースにアクセス
              </button>
              <button type="button" disabled={busy} onClick={logout}>
                ログアウト
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.stack}>
            <p>未認証です。</p>
            <button type="button" disabled={busy} onClick={login}>
              PARでログイン
            </button>
          </div>
        )}
      </section>

      {busy && <p role="status">処理しています…</p>}
      {notice && (
        <p role="status" className={styles.success}>
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {displayText(error)}
        </p>
      )}
      {resource && (
        <section aria-labelledby="par-resource-heading" className={styles.card}>
          <h2 id="par-resource-heading">Resource Serverのレスポンス</h2>
          <pre className={styles.scroll}>{JSON.stringify(resource, null, 2)}</pre>
        </section>
      )}
      <LearningControls disabled={busy} />
      <FailureLab
        authenticated={session?.authenticated ?? false}
        ready={session !== null}
        disabled={busy}
        onBusyChange={setBusy}
        onRunResource={runConfidentialPARFailureLab}
        onRunPAR={() => runConfidentialPARFailureLab("par-mismatch")}
      />
      <TraceTimeline scenario="confidential-par" />
      <aside className={styles.notice}>
        confidential-parプロファイルではPARが必須です。認可リダイレクトに含めるのはclient_idと内容を読み取れないrequest_uriだけです。
        完全なリクエスト、PKCE verifier、state、DPoP秘密鍵はサーバー内に保持します。
      </aside>
    </main>
  );
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : "リクエストに失敗しました。";
}
