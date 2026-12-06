import { useEffect, useState } from "react";
import { getTraceEvents, subscribeTraceEvents, type TraceScenario } from "../features/trace/trace";
import styles from "./Learning.module.css";
import { displayText } from "./display-text";

const stepLabels: Record<string, string> = {
  authorization_request: "認可リクエスト",
  pushed_authorization_request: "PARリクエスト",
  token_exchange: "トークン交換",
  token_refresh: "トークン更新",
  resource_request: "リソースへのリクエスト",
  nonce_challenge: "nonceチャレンジ",
  failure_lab: "失敗ケースの検証",
  logout: "ログアウト",
};
const statusLabels = { success: "成功", rejected: "拒否", not_applicable: "対象外" };
const actorLabels: Record<string, string> = {
  browser: "ブラウザー",
  "client-server": "クライアントサーバー",
};

export function TraceTimeline({ scenario }: { scenario: TraceScenario }) {
  const [events, setEvents] = useState(getTraceEvents);
  useEffect(() => {
    const update = () => setEvents(getTraceEvents());
    const unsubscribe = subscribeTraceEvents(update);
    // Prune display data even while the page is idle. Nothing is persisted.
    const timer = window.setInterval(update, 1000);
    update();
    return () => {
      unsubscribe();
      window.clearInterval(timer);
    };
  }, []);
  const visible = events.filter((event) => event.scenario === scenario);
  return (
    <section aria-label="プロトコルの履歴" className={styles.card}>
      <h2>プロトコルの履歴</h2>
      <p className={styles.small}>
        履歴は30分で消えます。トークンと認可に関する機密情報はマスクしています。
        デコードしたJWTクレームは表示用のデータであり、検証済みであることを示すものではありません。
      </p>
      {visible.length === 0 ? (
        <p>プロトコルの履歴はまだありません。</p>
      ) : (
        <ol className={styles.timeline}>
          {visible.map((event, index) => {
            const section = /^RFC 9449 §(\d+(?:\.\d+)*)$/.exec(event.rfcSection)?.[1];
            const binding =
              event.jwkThumbprint && event.cnfJkt
                ? event.jwkThumbprint === event.cnfJkt
                  ? "鍵の紐づけが一致しています"
                  : "鍵の紐づけが一致していません"
                : "このステップでは鍵の紐づけを確認できません";
            return (
              <li key={`${event.timestamp}-${index}`} className={styles.event}>
                <h3>{stepLabels[event.protocolStep] ?? event.protocolStep}</h3>
                <p>
                  {actorLabels[event.actor] ?? event.actor} · {event.scenario} ·{" "}
                  <time dateTime={event.timestamp}>
                    {new Date(event.timestamp).toLocaleTimeString()}
                  </time>
                </p>
                <p>
                  検証結果: {statusLabels[event.validationResult.status]}
                  {event.validationResult.reason &&
                    ` — ${displayText(event.validationResult.reason)}`}
                </p>
                <p>{binding}</p>
                <dl className={styles.claims}>
                  <dt>JWKサムプリント</dt>
                  <dd>{event.jwkThumbprint || "—"}</dd>
                  <dt>アクセストークンのcnf.jkt</dt>
                  <dd>{event.cnfJkt || "—"}</dd>
                  <dt>アクセストークンのハッシュ（ath）</dt>
                  <dd>{event.ath || "—"}</dd>
                </dl>
                {section ? (
                  <a
                    href={`https://www.rfc-editor.org/rfc/rfc9449.html#section-${section}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {event.rfcSection}
                  </a>
                ) : (
                  <p>{event.rfcSection}</p>
                )}
                <details>
                  <summary>機密情報をマスクしたリクエストとレスポンス</summary>
                  <pre className={styles.scroll}>
                    {JSON.stringify({ request: event.request, response: event.response }, null, 2)}
                  </pre>
                </details>
                <details>
                  <summary>デコードしたJWTヘッダーとペイロード</summary>
                  <pre className={styles.scroll}>{JSON.stringify(event.jwt, null, 2)}</pre>
                </details>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
