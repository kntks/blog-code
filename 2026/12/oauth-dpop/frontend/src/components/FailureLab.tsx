import { useState } from "react";
import styles from "./Learning.module.css";
import { displayText } from "./display-text";
import {
  failureResult,
  failureSpec,
  parMismatch,
  resourceCases,
  type FailureCase,
  type FailureResult,
  type ResourceFailureCase,
} from "../features/lab/cases";

type Props = {
  authenticated: boolean;
  ready?: boolean;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
  onRunResource: (id: ResourceFailureCase) => Promise<FailureResult>;
  onRunPAR?: () => Promise<FailureResult>;
};
export function FailureLab({
  authenticated,
  ready = authenticated,
  disabled,
  onBusyChange,
  onRunResource,
  onRunPAR,
}: Props) {
  const [id, setId] = useState<FailureCase>("wrong-key");
  const [result, setResult] = useState<FailureResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const spec = failureSpec(id);
  const run = async () => {
    setResult(null);
    setError(null);
    onBusyChange(true);
    try {
      const value = id === "par-mismatch" ? await onRunPAR?.() : await onRunResource(id);
      if (!value || value.case !== id) throw new Error("想定外のラボレスポンスです");
      const observed = failureResult(id, value.responses);
      observed.matched = observed.matched && value.matched;
      setResult(observed);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "ラボのリクエストに失敗しました");
    } finally {
      onBusyChange(false);
    }
  };
  return (
    <section aria-label="DPoP失敗ケースラボ" className={styles.card}>
      <h2>DPoP失敗ケースラボ</h2>
      <p className={styles.small}>
        ローカルの学習機能で意図的に不正なリクエストを送信します。通常の検証は変更しません。
        リソースのケースにはログインが必要です。通常アクセスの設定とは別に、ケースに応じたnonce検証あり・なしのエンドポイントを選びます。
      </p>
      <label className={styles.field}>
        失敗ケース
        <select
          aria-label="失敗ケース"
          value={id}
          disabled={disabled}
          onChange={(event) => {
            setId(event.currentTarget.value as FailureCase);
            setResult(null);
            setError(null);
          }}
        >
          {resourceCases.map((item) => (
            <option key={item.id} value={item.id}>
              {item.label}
            </option>
          ))}
          {onRunPAR && <option value={parMismatch.id}>{parMismatch.label}</option>}
        </select>
      </label>
      <p>変更内容: {spec.mutation}</p>
      <p>
        期待する結果:{" "}
        {spec.statuses
          .map((status, index) => `${status}${spec.errors[index] ? ` ${spec.errors[index]}` : ""}`)
          .join(" → ")}
      </p>
      <p className={styles.small}>
        ラボでの確認: {spec.inspection}。ローカルでのリクエスト生成と確認の説明であり、Resource
        Server内部の診断結果ではありません。
      </p>
      <a
        href={`https://www.rfc-editor.org/rfc/rfc9449.html#section-${spec.rfc}`}
        target="_blank"
        rel="noreferrer"
      >
        RFC 9449 §{spec.rfc}
      </a>
      <div>
        <button
          type="button"
          disabled={disabled || (id === "par-mismatch" ? !ready : !authenticated)}
          onClick={() => void run()}
        >
          失敗ケースを実行
        </button>
      </div>
      {error && <p role="alert">{displayText(error)}</p>}
      {result && (
        <section aria-label="失敗ケースの結果" className={styles.stack} aria-live="polite">
          <h3>
            {result.matched
              ? "期待どおりの結果を確認しました"
              : "想定外の結果です。プロトコルのレスポンスを確認してください"}
          </h3>
          <ol>
            {result.responses.map((response, index) => (
              <li key={index}>
                ステップ {index + 1}: HTTP {response.status}
                {response.error && ` ${response.error}`}
                {response.nonceIssued && " · nonce発行済み"}
              </li>
            ))}
          </ol>
          <p>
            機密情報をマスクしたリクエスト、クレーム、確認結果は、下のプロトコルの履歴に表示します。
            生のトークン、鍵、nonce値は表示しません。
          </p>
        </section>
      )}
    </section>
  );
}
