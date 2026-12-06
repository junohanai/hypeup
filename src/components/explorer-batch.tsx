import { Link } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, ListPlus, Square, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { LogoMark, Wordmark } from "@/components/logo";
import { getExplorerBatchCache } from "@/lib/instagram/discovery-batch-api";
import {
  DISCOVERY_BATCH_LIMIT,
  DISCOVERY_COMPARISON_GAP_MS,
  type DiscoveryProgress,
} from "@/lib/instagram/discovery";
import { parseBatchInput, type BatchInput } from "./explorer-batch-input";
import {
  runComparisonQueue,
  stopsComparisonQueue,
  type ComparisonFailure,
  type ComparisonResult,
} from "./explorer-comparison-queue";
import "./explorer-batch.css";

type Job =
  | { state: "queued" | "retrying" }
  | { state: "looking"; progress?: DiscoveryProgress }
  | { state: "failed"; failure: ComparisonFailure };
type Row = { username: string; result?: ComparisonResult; job?: Job };
type ActiveBatch = { selection: string; controller: AbortController };

const count = new Intl.NumberFormat("ko-KR");
const date = new Intl.DateTimeFormat("ko-KR", {
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Seoul",
});

function blockedResult(reason?: string) {
  return reason === "private" || stopsComparisonQueue(reason);
}

function delayUntil(time: number, signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve(false);
  const remaining = time - Date.now();
  if (remaining <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const settle = (ready: boolean) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(ready);
    };
    const abort = () => settle(false);
    const timer = setTimeout(() => settle(true), remaining);
    signal.addEventListener("abort", abort, { once: true });
  });
}

function stageLabel(progress?: DiscoveryProgress) {
  if (progress?.retrying) return "프로필 다시 확인 중";
  switch (progress?.stage) {
    case "collecting":
      return "콘텐츠 지표 확인 중";
    case "summarizing":
      return "조회 결과 정리 중";
    case "profile":
      return "프로필 확인 중";
    default:
      return "조회 중";
  }
}

export function ExplorerBatch({
  selection,
  initial,
  initialNotice = null,
  initialDraft = "",
  embedded = false,
  visible = true,
  onSelectionChange,
}: {
  selection: string;
  initial: readonly ComparisonResult[];
  initialNotice?: BatchInput | null;
  initialDraft?: string;
  embedded?: boolean;
  visible?: boolean;
  onSelectionChange: (usernames: string[]) => Promise<void>;
}) {
  const usernames = useMemo(
    () => (selection ? selection.split(",") : []),
    [selection],
  );
  const [draft, setDraft] = useState(initialDraft);
  const [notice, setNotice] = useState<BatchInput | null>(null);
  const [selectionError, setSelectionError] = useState(false);
  const [changing, setChanging] = useState(false);
  const [pausedSelection, setPausedSelection] = useState<string | null>(null);
  const [runningSelection, setRunningSelection] = useState<string | null>(null);
  const [completed, setCompleted] = useState(
    () => new Map<string, ComparisonResult>(),
  );
  const [jobs, setJobs] = useState(() => new Map<string, Job>());
  const active = useRef<ActiveBatch | null>(null);
  const selectionPending = useRef(false);
  const nextAttemptAt = useRef(0);
  const focusedInput = useRef<HTMLTextAreaElement | null>(null);
  const busy = runningSelection === selection;
  const paused = pausedSelection === selection;
  const locked = busy || changing;

  useEffect(
    () => () => {
      if (active.current?.selection === selection) {
        active.current.controller.abort();
        active.current = null;
        nextAttemptAt.current = Date.now() + DISCOVERY_COMPARISON_GAP_MS;
        setRunningSelection((running) =>
          running === selection ? null : running,
        );
        if (embedded) setPausedSelection(selection);
      }
    },
    [embedded, selection, visible],
  );

  const saved = useMemo(
    () =>
      new Map(initial.map((response) => [response.result.username, response])),
    [initial],
  );
  const rows: Row[] = usernames.map((username) => ({
    username,
    result: completed.get(username) ?? saved.get(username),
    job: jobs.get(username),
  }));
  const stoppedByRestriction = rows.some(
    (row) =>
      !row.result &&
      row.job?.state === "failed" &&
      stopsComparisonQueue(row.job.failure.reason),
  );
  const current = busy
    ? rows.find(
        (row) =>
          !row.result &&
          (row.job?.state === "looking" || row.job?.state === "retrying"),
      )
    : undefined;
  const successful = rows.filter((row) => row.result).length;
  const failed = rows.filter(
    (row) => !row.result && row.job?.state === "failed",
  ).length;
  const remaining = rows.length - successful - failed - (current ? 1 : 0);
  const candidates = rows.filter(
    (row) =>
      !row.result &&
      !(row.job?.state === "failed" && blockedResult(row.job.failure.reason)),
  );
  const canAdd = usernames.length < DISCOVERY_BATCH_LIMIT;
  const onlyFailuresRemain = candidates.every(
    (row) => row.job?.state === "failed",
  );

  async function changeSelection(next: string[], after?: () => void) {
    if (active.current || selectionPending.current) return;
    selectionPending.current = true;
    setSelectionError(false);
    setChanging(true);
    try {
      await onSelectionChange(next);
      after?.();
    } catch {
      setSelectionError(true);
    } finally {
      selectionPending.current = false;
      setChanging(false);
    }
  }

  function addToQueue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked) return;
    const parsed = parseBatchInput(draft, usernames);
    setNotice(parsed);
    if (parsed.added.length) {
      void changeSelection(parsed.usernames, () => setDraft(""));
    }
  }

  function clearSelection() {
    void changeSelection([], () => {
      setDraft("");
      setNotice(null);
      setCompleted(new Map());
      setJobs(new Map());
      setPausedSelection(null);
      requestAnimationFrame(() => focusedInput.current?.focus());
    });
  }

  async function start() {
    if (
      active.current ||
      selectionPending.current ||
      stoppedByRestriction ||
      !candidates.length
    )
      return;
    let targets = candidates.map((row) => row.username);
    const run = { selection, controller: new AbortController() };
    active.current = run;
    setRunningSelection(selection);
    setPausedSelection(null);
    const { signal } = run.controller;
    try {
      // The server may have completed a lookup after we stopped reading it.
      // Recheck interrupted or failed rows once before sending another POST.
      if (paused || candidates.some((row) => row.job?.state === "failed")) {
        const refreshed = await getExplorerBatchCache({
          data: { usernames: targets },
          signal,
        }).catch(() => []);
        if (active.current !== run || signal.aborted) return;
        const hits = new Map(
          refreshed.map((result) => [result.result.username, result]),
        );
        if (hits.size) {
          setCompleted((previous) => new Map([...previous, ...hits]));
          targets = targets.filter((username) => !hits.has(username));
        }
      }
      if (!targets.length || !(await delayUntil(nextAttemptAt.current, signal)))
        return;
      setJobs((previous) => {
        const next = new Map(previous);
        targets.forEach((username) => next.set(username, { state: "queued" }));
        return next;
      });
      await runComparisonQueue(targets, signal, (username, event) => {
        if (active.current !== run) return;
        if (event.state === "done") {
          nextAttemptAt.current = Date.now() + DISCOVERY_COMPARISON_GAP_MS;
          if (event.response.ok) {
            const result = event.response;
            setCompleted((previous) => new Map(previous).set(username, result));
          } else {
            const failure = event.response;
            setJobs((previous) =>
              new Map(previous).set(username, { state: "failed", failure }),
            );
          }
        } else {
          setJobs((previous) => new Map(previous).set(username, event));
        }
      });
    } finally {
      if (active.current === run) {
        active.current = null;
        setRunningSelection(null);
      }
    }
  }

  function pause() {
    if (!active.current) return;
    active.current.controller.abort();
    active.current = null;
    nextAttemptAt.current = Date.now() + DISCOVERY_COMPARISON_GAP_MS;
    setRunningSelection(null);
    setPausedSelection(selection);
  }

  const pendingNotice = notice ?? initialNotice;
  const startLabel = paused
    ? "남은 조회 재개"
    : onlyFailuresRemain
      ? "실패한 계정 다시 조회"
      : "조회 시작";
  const Workspace = embedded ? "div" : "main";
  const Title = embedded ? "h2" : "h1";
  const Subheading = embedded ? "h3" : "h2";

  return (
    <div
      className={
        embedded
          ? "explorer-batch explorer-batch-embedded"
          : "creator-explorer explorer-batch min-h-dvh"
      }
    >
      {!embedded ? (
        <header className="explorer-masthead explorer-width">
          <Link to="/" aria-label="Lens 홈" className="explorer-wordmark">
            <LogoMark className="size-8" />
            <Wordmark />
          </Link>
          <Link to="/explore" className="explorer-link">
            <ArrowLeft size={16} aria-hidden="true" /> 탐색으로
          </Link>
        </header>
      ) : null}

      <Workspace
        className={
          embedded
            ? "explorer-batch-main"
            : "explorer-width explorer-batch-main"
        }
      >
        <section
          className="explorer-batch-hero"
          aria-labelledby="explorer-batch-heading"
        >
          {!embedded ? (
            <p className="explorer-batch-kicker">Creator Explorer</p>
          ) : null}
          <Title id="explorer-batch-heading">연속 조회</Title>
          <p>
            최대 다섯 계정을 목록에 담으세요. 저장된 결과가 없는 계정만 한 번에
            하나씩 조회해요.
          </p>
        </section>

        <div className="explorer-batch-workspace">
          <section
            className="explorer-batch-entry"
            aria-labelledby="explorer-batch-add"
          >
            <Subheading id="explorer-batch-add">계정 추가</Subheading>
            <form onSubmit={addToQueue}>
              <label htmlFor="explorer-batch-input">
                인스타그램 아이디 또는 프로필 링크
              </label>
              <p id="explorer-batch-input-help">
                여러 계정을 줄바꿈, 쉼표 또는 공백으로 구분해 붙여 넣으세요.
              </p>
              <textarea
                ref={focusedInput}
                id="explorer-batch-input"
                className="explorer-batch-input"
                aria-describedby="explorer-batch-input-help"
                placeholder="@아이디 또는 프로필 링크"
                value={draft}
                rows={4}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={locked}
                onChange={(event) => {
                  setDraft(event.target.value);
                  setNotice(null);
                }}
              />
              <div className="explorer-batch-add-actions">
                <span>
                  {usernames.length} / {DISCOVERY_BATCH_LIMIT}개 선택
                </span>
                <button
                  className="explorer-batch-primary"
                  type="submit"
                  disabled={locked || !draft.trim()}
                >
                  <ListPlus size={16} aria-hidden="true" /> 목록에 추가
                </button>
              </div>
              {!canAdd ? (
                <p className="explorer-batch-capacity">
                  다섯 계정이 선택되어 있어요. 새 계정을 담으려면 목록에서
                  하나를 제외하세요.
                </p>
              ) : null}
            </form>
            {pendingNotice ? <PasteNotice notice={pendingNotice} /> : null}
            {selectionError ? (
              <p className="explorer-batch-notice" role="alert">
                목록을 저장하지 못했어요. 다시 시도해 주세요.
              </p>
            ) : null}
          </section>

          <section
            className="explorer-batch-queue"
            aria-labelledby="explorer-batch-list"
          >
            <div className="explorer-batch-queue-heading">
              <Subheading id="explorer-batch-list">조회 목록</Subheading>
              {rows.length ? (
                <button
                  type="button"
                  className="explorer-batch-clear"
                  disabled={locked}
                  onClick={clearSelection}
                >
                  목록 비우기
                </button>
              ) : null}
            </div>

            {rows.length ? (
              <>
                <div
                  className="explorer-batch-summary"
                  aria-label="계정 처리 현황"
                >
                  <span>
                    <strong>{successful}</strong> 완료
                  </span>
                  <span>
                    <strong>{failed}</strong> 실패
                  </span>
                  <span>
                    <strong>{remaining}</strong> 남음
                  </span>
                </div>
                <div
                  className="explorer-batch-track"
                  role="progressbar"
                  aria-label="연속 조회 진행 상황"
                  aria-valuemin={0}
                  aria-valuemax={rows.length}
                  aria-valuenow={successful + failed}
                  aria-valuetext={`${rows.length}개 중 ${successful + failed}개 처리`}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      width: `${((successful + failed) / rows.length) * 100}%`,
                    }}
                  />
                </div>
                <ol
                  className="explorer-batch-rows"
                  aria-label="계정별 조회 상태"
                >
                  {rows.map((row, index) => (
                    <BatchRow
                      key={row.username}
                      row={row}
                      number={index + 1}
                      busy={busy}
                      blocked={stoppedByRestriction}
                      locked={locked}
                      onRemove={() =>
                        void changeSelection(
                          usernames.filter(
                            (username) => username !== row.username,
                          ),
                        )
                      }
                    />
                  ))}
                </ol>
                <div className="explorer-batch-run">
                  <p
                    className="explorer-batch-status"
                    role="status"
                    aria-atomic="true"
                  >
                    {current
                      ? `@${current.username} 확인 중 · 남은 계정 ${remaining}개`
                      : busy
                        ? `다음 조회 준비 중 · 남은 계정 ${remaining}개`
                        : stoppedByRestriction
                          ? "조회 제한으로 멈췄어요. 남은 계정은 아직 조회하지 않았어요."
                          : paused
                            ? "조회가 중지됐어요. 완료된 결과는 그대로 볼 수 있어요."
                            : candidates.length
                              ? "조회가 시작되기 전까지 새 계정을 조회하지 않아요."
                              : "목록의 조회 결과를 확인해 보세요."}
                  </p>
                  {busy ? (
                    <button
                      type="button"
                      className="explorer-batch-secondary"
                      onClick={pause}
                    >
                      <Square size={15} aria-hidden="true" /> 중지
                    </button>
                  ) : candidates.length && !stoppedByRestriction ? (
                    <button
                      type="button"
                      className="explorer-batch-primary explorer-batch-start"
                      disabled={changing}
                      onClick={() => void start()}
                    >
                      {startLabel} <ArrowRight size={16} aria-hidden="true" />
                    </button>
                  ) : null}
                </div>
              </>
            ) : (
              <p className="explorer-batch-empty">아직 추가한 계정이 없어요.</p>
            )}
          </section>
        </div>
      </Workspace>
    </div>
  );
}

function PasteNotice({ notice }: { notice: BatchInput }) {
  const { added, invalid, overflow, duplicates, tooLong } = notice;
  if (
    !added.length &&
    !invalid.length &&
    !overflow.length &&
    !duplicates &&
    !tooLong
  )
    return null;
  return (
    <div className="explorer-batch-notice" role="status" aria-atomic="true">
      {tooLong ? (
        <p>입력한 내용이 너무 길어요. 아이디와 프로필 링크만 넣어 주세요.</p>
      ) : null}
      {added.length ? <p>{added.length}개 계정을 목록에 추가했어요.</p> : null}
      {invalid.length ? (
        <NoticeItems label="인식할 수 없는 입력" items={invalid} />
      ) : null}
      {overflow.length ? (
        <NoticeItems
          label="다섯 개를 넘어 추가되지 않은 계정"
          items={overflow.map((entry) => `@${entry}`)}
        />
      ) : null}
      {duplicates ? <p>중복 입력 {duplicates}개를 제외했어요.</p> : null}
    </div>
  );
}

function NoticeItems({ label, items }: { label: string; items: string[] }) {
  return (
    <p>
      <strong>
        {label} {items.length}개
      </strong>
      <span>
        {items
          .slice(0, 4)
          .map((item) => (item.length > 65 ? `${item.slice(0, 65)}…` : item))
          .join(", ")}
        {items.length > 4 ? ` 외 ${items.length - 4}개` : ""}
      </span>
    </p>
  );
}

function BatchRow({
  row,
  number,
  busy,
  blocked,
  locked,
  onRemove,
}: {
  row: Row;
  number: number;
  busy: boolean;
  blocked: boolean;
  locked: boolean;
  onRemove: () => void;
}) {
  const outcome = row.result;
  const job = row.job;
  const name = outcome?.result.name?.trim() || `@${row.username}`;
  const state = outcome
    ? outcome.analysis?.cached
      ? "cached"
      : "success"
    : job?.state === "failed"
      ? "failed"
      : busy && (job?.state === "looking" || job?.state === "retrying")
        ? "looking"
        : blocked
          ? "blocked"
          : "pending";
  const status =
    state === "cached"
      ? "저장된 결과"
      : state === "success"
        ? "조회 완료"
        : state === "failed"
          ? "조회 실패"
          : state === "blocked"
            ? "조회 제한으로 대기"
            : state === "looking"
              ? job?.state === "retrying"
                ? "잠시 기다린 뒤 다시 조회"
                : stageLabel(
                    job?.state === "looking" ? job.progress : undefined,
                  )
              : "대기 중";
  const analyzedAt = outcome?.analysis?.analyzedAt;
  const time = analyzedAt ? Date.parse(analyzedAt) : NaN;

  return (
    <li
      className="explorer-batch-row"
      data-username={row.username}
      data-state={state}
    >
      <span className="explorer-batch-row-number" aria-hidden="true">
        {String(number).padStart(2, "0")}
      </span>
      <div className="explorer-batch-row-info">
        <h3>{name}</h3>
        {name !== `@${row.username}` ? <p>@{row.username}</p> : null}
        {outcome && outcome.result.followers !== null ? (
          <p>팔로워 {count.format(outcome.result.followers)}명</p>
        ) : null}
        {!outcome && job?.state === "failed" ? (
          <p className="explorer-batch-row-error">{job.failure.error}</p>
        ) : null}
      </div>
      <div className="explorer-batch-row-status">
        <span>{status}</span>
        {analyzedAt && Number.isFinite(time) ? (
          <time dateTime={analyzedAt}>{date.format(time)}</time>
        ) : null}
      </div>
      {outcome && outcome.result.source !== "lens" ? (
        <Link
          className="explorer-batch-report"
          to="/explore"
          search={{ creator: row.username }}
          preload={false}
        >
          저장된 리포트 보기 <ArrowRight size={15} aria-hidden="true" />
        </Link>
      ) : outcome?.result.lensUsername ? (
        <Link
          className="explorer-batch-report"
          to="/$username"
          params={{ username: outcome.result.lensUsername }}
          preload={false}
        >
          Lens 프로필 보기 <ArrowRight size={15} aria-hidden="true" />
        </Link>
      ) : null}
      <button
        className="explorer-batch-remove"
        type="button"
        aria-label={`@${row.username} 제외`}
        disabled={locked}
        onClick={onRemove}
      >
        <X size={18} aria-hidden="true" />
      </button>
    </li>
  );
}
