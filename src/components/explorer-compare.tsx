import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, Pencil, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { LogoMark, Wordmark } from "@/components/logo";
import {
  DISCOVERY_COMPARISON_LIMIT,
  DISCOVERY_QUERY_LENGTH,
  normalizeInstagramHandle,
  type DiscoveryProgress,
} from "@/lib/instagram/discovery";
import {
  MIN_OUTLIER_SAMPLE,
  summarizeDiscoveryPerformance,
} from "@/lib/instagram/discovery-performance";
import {
  runComparisonQueue,
  stopsComparisonQueue,
  type ComparisonFailure,
  type ComparisonResult,
} from "./explorer-comparison-queue";
import "./explorer-compare.css";

const accountLetters = ["A", "B", "C", "D"] as const;
type AccountLetter = (typeof accountLetters)[number];

const metrics = [
  { key: "likes", label: "좋아요" },
  { key: "comments", label: "댓글" },
  { key: "views", label: "조회수" },
] as const;
const kinds = [
  { key: "all", label: "전체 콘텐츠" },
  { key: "post", label: "게시물" },
  { key: "reel", label: "릴스" },
] as const;
type MetricKey = (typeof metrics)[number]["key"];
type ContentKind = (typeof kinds)[number]["key"];
type Performance = ReturnType<typeof summarizeDiscoveryPerformance>;

type Job =
  | { state: "queued" }
  | { state: "looking"; progress?: DiscoveryProgress }
  | { state: "retrying" }
  | { state: "error"; failure: ComparisonFailure };
type Account = {
  username: string;
  letter: AccountLetter;
  analysis?: ComparisonResult;
};
type MeasuredAccount = Omit<Account, "analysis"> & {
  analysis: ComparisonResult;
  performance: Performance;
};

const count = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat("ko-KR", {
  notation: "compact",
  maximumFractionDigits: 1,
});
const percent = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 2,
});
const date = new Intl.DateTimeFormat("ko-KR", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Seoul",
});

function displayNumber(value: number | null | undefined) {
  return typeof value === "number" && Number.isFinite(value)
    ? count.format(value)
    : "—";
}

function accountName(account: Account) {
  return account.analysis?.result.name?.trim() || `@${account.username}`;
}

function blockedAccount(reason: string | undefined) {
  return reason === "private" || stopsComparisonQueue(reason);
}

function jobLabel(job?: Job) {
  switch (job?.state) {
    case "queued":
      return "분석 대기";
    case "retrying":
      return "다른 분석이 끝나기를 기다리는 중";
    case "looking":
      if (job.progress?.retrying) return "프로필을 다시 불러오는 중";
      if (job.progress?.stage === "collecting") return "콘텐츠 지표 확인 중";
      if (job.progress?.stage === "summarizing") return "분석 정리 중";
      return "프로필 확인 중";
    case "error":
      return "분석할 수 없음";
    default:
      return "저장된 분석 없음";
  }
}

export function ExplorerCompare({
  selection,
  initial,
  onSelectionChange,
}: {
  selection: string;
  initial: readonly ComparisonResult[];
  onSelectionChange: (usernames: string[]) => Promise<void>;
}) {
  const usernames = useMemo(
    () => (selection ? selection.split(",") : []),
    [selection],
  );
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [changing, setChanging] = useState(false);
  const [runningSelection, setRunningSelection] = useState<string | null>(null);
  const [completed, setCompleted] = useState(
    () => new Map<string, ComparisonResult>(),
  );
  const [jobs, setJobs] = useState(() => new Map<string, Job>());
  const [metric, setMetric] = useState<MetricKey>("likes");
  const [kind, setKind] = useState<ContentKind>("all");
  const active = useRef<{
    selection: string;
    controller: AbortController;
  } | null>(null);
  const selectionPending = useRef(false);
  const input = useRef<HTMLInputElement | null>(null);
  const busy = runningSelection === selection;
  const locked = changing || busy;

  useEffect(
    () => () => {
      if (active.current?.selection === selection) {
        active.current.controller.abort();
        active.current = null;
      }
    },
    [selection],
  );

  const saved = useMemo(
    () =>
      new Map(initial.map((response) => [response.result.username, response])),
    [initial],
  );
  const accounts = useMemo(
    () =>
      usernames.map((username, index) => ({
        username,
        letter: accountLetters[index],
        analysis: completed.get(username) ?? saved.get(username),
      })),
    [completed, saved, usernames],
  );
  const measured = useMemo(
    () =>
      accounts.flatMap((account): MeasuredAccount[] =>
        account.analysis
          ? [
              {
                ...account,
                analysis: account.analysis,
                performance: summarizeDiscoveryPerformance(
                  account.analysis.result,
                  kind,
                ),
              },
            ]
          : [],
      ),
    [accounts, kind],
  );

  function rowJob(username: string) {
    const job = jobs.get(username);
    return busy || job?.state === "error" ? job : undefined;
  }

  const missing = accounts.filter((account) => {
    const job = jobs.get(account.username);
    return (
      !account.analysis &&
      !(job?.state === "error" && blockedAccount(job.failure.reason))
    );
  });
  const temporarilyBlocked = accounts.some((account) => {
    const job = jobs.get(account.username);
    return (
      !account.analysis &&
      job?.state === "error" &&
      stopsComparisonQueue(job.failure.reason)
    );
  });

  async function changeSelection(next: string[]) {
    if (active.current || selectionPending.current) return;
    selectionPending.current = true;
    setChanging(true);
    setMessage(null);
    try {
      await onSelectionChange(next);
      setDraft("");
      setEditing(null);
    } catch {
      setMessage("계정 목록을 바꾸지 못했어요. 다시 시도해 주세요.");
    } finally {
      selectionPending.current = false;
      setChanging(false);
    }
  }

  function edit(username: string) {
    setEditing(username);
    setDraft(`@${username}`);
    setMessage(null);
    requestAnimationFrame(() => {
      input.current?.focus();
      input.current?.select();
    });
  }

  function addAccount(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked) return;
    const username = normalizeInstagramHandle(draft);
    if (!username) {
      setMessage("인스타그램 아이디 또는 프로필 링크를 확인해 주세요.");
      return;
    }
    if (username === editing) {
      setEditing(null);
      setDraft("");
      setMessage(null);
      return;
    }
    if (usernames.includes(username)) {
      setMessage("이미 비교 목록에 있는 계정이에요.");
      return;
    }
    if (!editing && usernames.length >= DISCOVERY_COMPARISON_LIMIT) return;
    void changeSelection(
      editing
        ? usernames.map((value) => (value === editing ? username : value))
        : [...usernames, username],
    );
  }

  async function analyzeMissing() {
    if (
      active.current ||
      selectionPending.current ||
      !missing.length ||
      temporarilyBlocked
    )
      return;
    const targets = missing.map(({ username }) => username);
    const run = { selection, controller: new AbortController() };
    active.current = run;
    setRunningSelection(selection);
    setJobs((previous) => {
      const next = new Map(previous);
      targets.forEach((username) => next.set(username, { state: "queued" }));
      return next;
    });
    try {
      await runComparisonQueue(
        targets,
        run.controller.signal,
        (username, event) => {
          if (active.current !== run) return;
          if (event.state === "done") {
            if (event.response.ok) {
              const analysis = event.response;
              setCompleted((previous) =>
                new Map(previous).set(username, analysis),
              );
            } else {
              const failure = event.response;
              setJobs((previous) =>
                new Map(previous).set(username, { state: "error", failure }),
              );
            }
          } else {
            setJobs((previous) => new Map(previous).set(username, event));
          }
        },
      );
    } finally {
      if (active.current === run) {
        active.current = null;
        setRunningSelection(null);
      }
    }
  }

  function stopAnalysis() {
    active.current?.controller.abort();
    active.current = null;
    setRunningSelection(null);
  }

  const activeStatus = busy
    ? accounts.find((account) => {
        const job = jobs.get(account.username);
        return (
          !account.analysis &&
          (job?.state === "looking" || job?.state === "retrying")
        );
      })
    : undefined;
  const metricLabel = metrics.find(({ key }) => key === metric)!.label;

  return (
    <div className="creator-explorer explorer-compare min-h-dvh">
      <header className="explorer-masthead explorer-width">
        <Link to="/" aria-label="Lens 홈" className="explorer-wordmark">
          <LogoMark className="size-8" />
          <Wordmark />
        </Link>
        <Link to="/explore" className="explorer-link">
          <ArrowLeft size={16} aria-hidden="true" /> 탐색으로
        </Link>
      </header>

      <main className="explorer-width explorer-compare-main">
        <section
          className="explorer-compare-hero"
          aria-labelledby="explorer-compare-heading"
        >
          <p className="explorer-compare-kicker">Creator Explorer</p>
          <h1 id="explorer-compare-heading">인플루언서 비교</h1>
          <p className="explorer-compare-intro">
            최대 네 계정의 콘텐츠 반응과 성과 분포를 한눈에 비교해 보세요.
          </p>
        </section>

        <section
          className="explorer-compare-selection"
          aria-labelledby="explorer-compare-accounts"
        >
          <div className="explorer-compare-heading">
            <h2 id="explorer-compare-accounts">비교할 계정</h2>
            <span className="explorer-compare-meta-count">
              {accounts.length} / {DISCOVERY_COMPARISON_LIMIT}
            </span>
          </div>

          {accounts.length ? (
            <ul className="explorer-compare-accounts" aria-label="선택한 계정">
              {accounts.map((account) => (
                <AccountCard
                  key={account.username}
                  account={account}
                  job={rowJob(account.username)}
                  editing={editing === account.username}
                  locked={locked}
                  onEdit={() => edit(account.username)}
                  onRemove={() =>
                    void changeSelection(
                      usernames.filter((value) => value !== account.username),
                    )
                  }
                />
              ))}
            </ul>
          ) : (
            <p className="explorer-compare-empty-text">
              탐색 화면에서 계정을 담거나 아래에 인스타그램 아이디를 직접 입력할
              수 있어요.
            </p>
          )}

          {accounts.length < DISCOVERY_COMPARISON_LIMIT || editing ? (
            <form onSubmit={addAccount} className="explorer-compare-form">
              <label htmlFor="explorer-compare-handle">
                {editing
                  ? `@${editing} 수정`
                  : "인스타그램 아이디 또는 프로필 링크"}
              </label>
              <div className="explorer-compare-input-row">
                <input
                  id="explorer-compare-handle"
                  ref={input}
                  value={draft}
                  onChange={(event) => {
                    setDraft(event.target.value);
                    setMessage(null);
                  }}
                  aria-describedby={
                    message ? "explorer-compare-input-message" : undefined
                  }
                  aria-invalid={Boolean(message)}
                  placeholder="@아이디 또는 프로필 링크"
                  maxLength={DISCOVERY_QUERY_LENGTH}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  disabled={locked}
                />
                <button
                  className="explorer-compare-button"
                  type="submit"
                  disabled={locked || !draft.trim()}
                >
                  {editing ? (
                    "적용"
                  ) : (
                    <>
                      <Plus size={16} aria-hidden="true" /> 추가
                    </>
                  )}
                </button>
                {editing ? (
                  <button
                    className="explorer-compare-secondary"
                    type="button"
                    disabled={locked}
                    onClick={() => {
                      setEditing(null);
                      setDraft("");
                      setMessage(null);
                    }}
                  >
                    취소
                  </button>
                ) : null}
              </div>
            </form>
          ) : null}
          {message ? (
            <p
              id="explorer-compare-input-message"
              className="explorer-compare-error"
              role="alert"
            >
              {message}
            </p>
          ) : null}

          {accounts.length ? (
            <div className="explorer-compare-actions">
              <div role="status" aria-atomic="true">
                {activeStatus ? (
                  <p>
                    <strong>
                      {measured.length} / {accounts.length}개 준비
                    </strong>{" "}
                    · {jobLabel(jobs.get(activeStatus.username))}
                  </p>
                ) : temporarilyBlocked ? (
                  <p>Instagram 조회 제한으로 남은 분석을 멈췄어요.</p>
                ) : missing.length ? (
                  <p>
                    저장된 결과는 바로 표시하고, 없는 {missing.length}개 계정만
                    분석해요.
                  </p>
                ) : (
                  <p>
                    {measured.length} / {accounts.length}개 계정 결과를 확인할
                    수 있어요.
                  </p>
                )}
              </div>
              {busy ? (
                <button
                  className="explorer-compare-secondary"
                  type="button"
                  onClick={stopAnalysis}
                >
                  분석 중지
                </button>
              ) : missing.length && !temporarilyBlocked ? (
                <button
                  className="explorer-compare-button explorer-compare-lookup"
                  type="button"
                  disabled={changing}
                  onClick={() => void analyzeMissing()}
                >
                  남은 {missing.length}개 계정 분석{" "}
                  <ArrowRight size={16} aria-hidden="true" />
                </button>
              ) : null}
            </div>
          ) : null}
        </section>

        {measured.length ? (
          <section
            className="explorer-compare-results"
            aria-labelledby="explorer-compare-results"
          >
            <div className="explorer-compare-heading">
              <h2 id="explorer-compare-results">콘텐츠 성과 비교</h2>
              <span className="explorer-compare-meta-count">
                {measured.length}개 계정
              </span>
            </div>
            <div className="explorer-compare-filters">
              <div
                className="explorer-compare-toggle"
                role="group"
                aria-label="성과 지표"
              >
                {metrics.map(({ key, label }) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={metric === key}
                    onClick={() => setMetric(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <div
                className="explorer-compare-toggle explorer-compare-toggle-kind"
                role="group"
                aria-label="콘텐츠 유형"
              >
                {kinds.map(({ key, label }) => (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={kind === key}
                    onClick={() => setKind(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="explorer-compare-charts">
              <MedianChart
                accounts={measured}
                metric={metric}
                label={metricLabel}
              />
              <QuartileChart
                accounts={measured}
                metric={metric}
                label={metricLabel}
              />
            </div>
            <AudienceComparison accounts={measured} />
          </section>
        ) : accounts.length ? (
          <div className="explorer-compare-waiting">
            확인된 결과부터 여기에 표시돼요.
          </div>
        ) : null}
      </main>
    </div>
  );
}

function AccountCard({
  account,
  job,
  editing,
  locked,
  onEdit,
  onRemove,
}: {
  account: Account;
  job?: Job;
  editing: boolean;
  locked: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const name = accountName(account);
  const analyzedAt = account.analysis?.analysis?.analyzedAt;
  const time = analyzedAt ? Date.parse(analyzedAt) : NaN;
  const status = account.analysis
    ? account.analysis.analysis?.cached
      ? "저장된 결과"
      : "분석 완료"
    : jobLabel(job);
  return (
    <li
      className="explorer-compare-account"
      data-account={account.letter}
      data-editing={editing}
    >
      <div className="explorer-compare-account-top">
        <span className="explorer-compare-letter">{account.letter}</span>
        <div className="explorer-compare-account-tools">
          <button
            type="button"
            aria-label={`@${account.username} 수정`}
            onClick={onEdit}
            disabled={locked}
          >
            <Pencil size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={`@${account.username} 제외`}
            onClick={onRemove}
            disabled={locked}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </div>
      <h3>{name}</h3>
      {name !== `@${account.username}` ? (
        <p className="explorer-compare-handle">@{account.username}</p>
      ) : null}
      <p
        className="explorer-compare-account-status"
        data-error={job?.state === "error" && !account.analysis}
      >
        <span>{status}</span>
        {analyzedAt && Number.isFinite(time) ? (
          <time dateTime={analyzedAt}>{date.format(time)}</time>
        ) : null}
      </p>
      {!account.analysis && job?.state === "error" ? (
        <p className="explorer-compare-account-detail">{job.failure.error}</p>
      ) : null}
    </li>
  );
}

function MedianChart({
  accounts,
  metric,
  label,
}: {
  accounts: MeasuredAccount[];
  metric: MetricKey;
  label: string;
}) {
  const maximum = Math.max(
    1,
    ...accounts.map(
      (account) => account.performance.metrics[metric].median ?? 0,
    ),
  );
  return (
    <section
      className="explorer-compare-chart"
      aria-labelledby="explorer-compare-median"
    >
      <h3 id="explorer-compare-median">콘텐츠당 {label} 중앙값</h3>
      <p className="explorer-compare-chart-note">
        수치가 확인된 콘텐츠를 크기순으로 정렬했을 때 가운데에 오는 값이에요.
      </p>
      <ul className="explorer-compare-bars">
        {accounts.map((account) => {
          const { median, mean, sample, adjustedMean, excluded } =
            account.performance.metrics[metric];
          return (
            <li
              className="explorer-compare-bar"
              key={account.username}
              data-account={account.letter}
            >
              <div className="explorer-compare-bar-label">
                <span className="explorer-compare-chart-name">
                  <span className="explorer-compare-letter">
                    {account.letter}
                  </span>
                  <span title={accountName(account)}>
                    {accountName(account)}
                  </span>
                </span>
                <strong>{displayNumber(median)}</strong>
              </div>
              <div className="explorer-compare-bar-track" aria-hidden="true">
                <span
                  style={{
                    width: `${median !== null ? (median / maximum) * 100 : 0}%`,
                  }}
                />
              </div>
              <span className="explorer-compare-sample">
                {sample
                  ? `측정 ${count.format(sample)}개${sample < MIN_OUTLIER_SAMPLE ? " · 표본 적음" : ""} · 평균 ${displayNumber(mean)}`
                  : "확인된 수치 없음"}
              </span>
              {excluded > 0 && adjustedMean !== null ? (
                <span className="explorer-compare-sample">
                  극단값 {displayNumber(excluded)}개 제외 시 평균{" "}
                  {displayNumber(adjustedMean)}
                </span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function QuartileChart({
  accounts,
  metric,
  label,
}: {
  accounts: MeasuredAccount[];
  metric: MetricKey;
  label: string;
}) {
  const [mode, setMode] = useState<"range" | "line">("range");
  const left = 32;
  const width = 293;
  const max = Math.max(
    1,
    ...accounts.map((account) => account.performance.metrics[metric].q3 ?? 0),
  );
  const plotEnd = accounts.length * 30 + 15;
  const plotHeight = plotEnd + 24;
  const x = (value: number) => left + (value / max) * width;
  const showPlot = accounts.some(
    (account) => account.performance.metrics[metric].median !== null,
  );
  return (
    <section
      className="explorer-compare-chart"
      aria-labelledby="explorer-compare-quartile"
    >
      <h3 id="explorer-compare-quartile">{label} 분포</h3>
      <p className="explorer-compare-chart-note">
        {mode === "range"
          ? "선은 하위 25% 지점부터 상위 25% 지점까지, 점은 중앙값이에요."
          : "각 계정의 세 분위수를 이은 선이에요. 시간에 따른 변화가 아니에요."}
      </p>
      {showPlot ? (
        <div
          className="explorer-compare-plot-toggle"
          role="group"
          aria-label="분포 그래프 보기"
        >
          <button
            type="button"
            aria-pressed={mode === "range"}
            onClick={() => setMode("range")}
          >
            구간
          </button>
          <button
            type="button"
            aria-pressed={mode === "line"}
            onClick={() => setMode("line")}
          >
            분위수 선
          </button>
        </div>
      ) : null}
      {showPlot && mode === "line" ? (
        <QuantileLines
          accounts={accounts}
          metric={metric}
          label={label}
          maximum={max}
        />
      ) : showPlot ? (
        <svg
          className="explorer-compare-plot"
          viewBox={`0 0 330 ${plotHeight}`}
          role="img"
          aria-label={`${label}의 25%, 중앙값, 75% 지점을 연결한 분포 그래프. 아래에 실제 숫자가 있어요.`}
        >
          {[0, max / 2, max].map((value, index) => (
            <g key={value}>
              <line
                className="explorer-compare-plot-grid"
                x1={x(value)}
                x2={x(value)}
                y1="7"
                y2={plotEnd}
              />
              <text
                className="explorer-compare-plot-tick"
                x={x(value)}
                y={plotEnd + 16}
                textAnchor={
                  index === 0 ? "start" : index === 2 ? "end" : "middle"
                }
              >
                {compact.format(value)}
              </text>
            </g>
          ))}
          {accounts.map((account, index) => {
            const { q1, median, q3 } = account.performance.metrics[metric];
            const y = 23 + index * 30;
            return (
              <g key={account.username} data-account={account.letter}>
                <text className="explorer-compare-plot-letter" x="5" y={y + 4}>
                  {account.letter}
                </text>
                {q1 !== null && median !== null && q3 !== null ? (
                  <>
                    <line
                      className="explorer-compare-plot-range"
                      x1={x(q1)}
                      x2={x(q3)}
                      y1={y}
                      y2={y}
                    />
                    <circle
                      className="explorer-compare-plot-end"
                      cx={x(q1)}
                      cy={y}
                      r="2.7"
                    />
                    <circle
                      className="explorer-compare-plot-end"
                      cx={x(q3)}
                      cy={y}
                      r="2.7"
                    />
                    <circle
                      className="explorer-compare-plot-median"
                      cx={x(median)}
                      cy={y}
                      r="4.2"
                    />
                  </>
                ) : (
                  <text
                    className="explorer-compare-plot-tick"
                    x={left + 6}
                    y={y + 4}
                  >
                    수치 없음
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      ) : (
        <p className="explorer-compare-no-metric">
          이 지표의 분포를 표시할 수 없어요.
        </p>
      )}
      <table className="explorer-compare-quartiles">
        <caption className="sr-only">{label} 계정별 분포 수치</caption>
        <thead>
          <tr>
            <th scope="col">계정</th>
            <th scope="col">25%</th>
            <th scope="col">중앙값</th>
            <th scope="col">75%</th>
          </tr>
        </thead>
        <tbody>
          {accounts.map((account) => {
            const { q1, median, q3 } = account.performance.metrics[metric];
            return (
              <tr key={account.username} data-account={account.letter}>
                <th
                  scope="row"
                  aria-label={`${account.letter} @${account.username}`}
                >
                  {account.letter}
                </th>
                <td>{displayNumber(q1)}</td>
                <td>{displayNumber(median)}</td>
                <td>{displayNumber(q3)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </section>
  );
}

function QuantileLines({
  accounts,
  metric,
  label,
  maximum,
}: {
  accounts: MeasuredAccount[];
  metric: MetricKey;
  label: string;
  maximum: number;
}) {
  const axes = [
    { x: 75, label: "25%" },
    { x: 183, label: "중앙값" },
    { x: 291, label: "75%" },
  ];
  const y = (value: number) => 96 - (value / maximum) * 82;
  return (
    <svg
      className="explorer-compare-plot"
      viewBox="0 0 330 120"
      role="img"
      aria-label={`${label}의 25%, 중앙값, 75% 지점을 계정별로 연결한 선 그래프`}
    >
      {[0, maximum / 2, maximum].map((value) => (
        <g key={value}>
          <line
            className="explorer-compare-plot-grid"
            x1="49"
            x2="307"
            y1={y(value)}
            y2={y(value)}
          />
          <text
            className="explorer-compare-plot-tick"
            x="43"
            y={y(value) + 4}
            textAnchor="end"
          >
            {compact.format(value)}
          </text>
        </g>
      ))}
      {axes.map((axis) => (
        <text
          key={axis.label}
          className="explorer-compare-plot-tick"
          x={axis.x}
          y="116"
          textAnchor="middle"
        >
          {axis.label}
        </text>
      ))}
      {accounts.map((account) => {
        const { q1, median, q3 } = account.performance.metrics[metric];
        if (q1 === null || median === null || q3 === null) return null;
        const points = [q1, median, q3].map((value, index) => ({
          x: axes[index].x,
          y: y(value),
        }));
        return (
          <g key={account.username} data-account={account.letter}>
            <polyline
              className="explorer-compare-plot-range"
              fill="none"
              points={points.map((point) => `${point.x},${point.y}`).join(" ")}
            />
            {points.map((point) => (
              <circle
                key={point.x}
                className="explorer-compare-plot-median"
                cx={point.x}
                cy={point.y}
                r="3.3"
              />
            ))}
          </g>
        );
      })}
    </svg>
  );
}

function AudienceComparison({ accounts }: { accounts: MeasuredAccount[] }) {
  return (
    <section
      className="explorer-compare-audience"
      aria-labelledby="explorer-compare-audience"
    >
      <div className="explorer-compare-heading">
        <h3 id="explorer-compare-audience">팔로워 대비 반응</h3>
      </div>
      <p className="explorer-compare-chart-note">
        좋아요와 댓글의 중앙값을 팔로워 1,000명 기준으로 환산했어요. 팔로우하지
        않는 사람의 반응도 포함되므로 팔로워의 진위나 정상 비율을 뜻하지 않아요.
      </p>
      <ul className="explorer-compare-audience-grid">
        {accounts.map((account) => {
          const { rop, ropSample, audience } = account.performance;
          return (
            <li key={account.username} data-account={account.letter}>
              <h4>
                <span className="explorer-compare-letter">
                  {account.letter}
                </span>
                {accountName(account)}
              </h4>
              <dl>
                <div>
                  <dt>팔로워</dt>
                  <dd>{displayNumber(account.analysis.result.followers)}</dd>
                </div>
                <div>
                  <dt>팔로워 대비 반응률 (ROP)</dt>
                  <dd>
                    {rop === null
                      ? "—"
                      : rop > 0 && rop < 0.0001
                        ? "<0.01%"
                        : percent.format(rop)}
                  </dd>
                </div>
                <div>
                  <dt>1,000명당 좋아요 중앙값</dt>
                  <dd>{displayNumber(audience.likesPerThousand)}</dd>
                </div>
                <div>
                  <dt>1,000명당 댓글 중앙값</dt>
                  <dd>{displayNumber(audience.commentsPerThousand)}</dd>
                </div>
              </dl>
              <p className="explorer-compare-sample">
                {ropSample
                  ? `ROP 측정 ${count.format(ropSample)}개${ropSample < 5 ? " · 표본 적음" : ""}`
                  : "ROP를 확인할 수 없어요."}
              </p>
            </li>
          );
        })}
      </ul>
      <p className="explorer-compare-footnote">
        ROP에는 좋아요와 댓글이 모두 확인된 콘텐츠만 넣었어요. 수치가 없으면 —로
        표시해요.
      </p>
    </section>
  );
}
