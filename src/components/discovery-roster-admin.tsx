import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  ListChecks,
  LoaderCircle,
  Monitor,
  Pause,
  Play,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import {
  checkDiscoveryRosterAdminBrowser,
  controlDiscoveryRoster,
  getDiscoveryRosterAdminStatus,
  inspectDiscoveryRosterAdminBrowser,
  listDiscoveryRosterAdminResults,
} from "@/lib/instagram/discovery-roster-admin-api";
import {
  DISCOVERY_ROSTER_SOURCES,
  type DiscoveryRosterAdminStatus,
  type RosterAccount,
  type RosterAccountPage,
  type RosterAction,
  type RosterResultQuery,
  type RosterRun,
  type RosterSource,
  type RosterTaskState,
} from "@/lib/instagram/discovery-roster-types";
import { cn } from "@/lib/utils";

const counts = new Intl.NumberFormat("ko-KR");
const percentages = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 2,
});
const times = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short",
  timeStyle: "short",
  timeZone: "Asia/Seoul",
});

const workerLabels: Record<
  DiscoveryRosterAdminStatus["worker"]["state"],
  string
> = {
  unconfigured: "설정 필요",
  waiting: "첫 연결 확인 대기",
  ready: "연결 정상",
  searching: "작업 처리 중",
  needs_login: "Instagram 로그인 필요",
  restricted: "Instagram 접근 제한",
  account_not_eligible: "조회 계정 확인 필요",
  offline: "연결 확인 불가",
};
const runLabels: Record<RosterRun["state"], string> = {
  running: "실행 중",
  paused: "일시 중지",
  completed: "수집 완료",
};
const taskLabels: Record<RosterTaskState, string> = {
  queued: "대기",
  running: "처리 중",
  done: "완료",
  partial: "일부 수집",
  skipped: "건너뜀",
  failed: "실패",
};
const actionLabels: Record<RosterAction, string> = {
  start: "수집 시작",
  pause: "일시 중지",
  resume: "수집 재개",
};
const busyLabels: Record<RosterAction, string> = {
  start: "시작 요청 중",
  pause: "중지 요청 중",
  resume: "재개 요청 중",
};
type PendingAction = RosterAction | "probe";

export function DiscoveryRosterAdmin() {
  const [status, setStatus] = useState<DiscoveryRosterAdminStatus | null>(null);
  const [statusError, setStatusError] = useState(false);
  const [pending, setPending] = useState<PendingAction | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const statusRead = useRef<AbortController | null>(null);
  const actionWrite = useRef<AbortController | null>(null);

  const refreshStatus = useCallback(async () => {
    if (document.hidden || statusRead.current || actionWrite.current) return;
    const request = new AbortController();
    statusRead.current = request;
    try {
      const next = await getDiscoveryRosterAdminStatus({
        signal: request.signal,
      });
      if (statusRead.current === request) {
        setStatus(next);
        setStatusError(false);
      }
    } catch {
      if (statusRead.current === request) setStatusError(true);
    } finally {
      if (statusRead.current === request) statusRead.current = null;
    }
  }, []);

  useEffect(() => {
    void refreshStatus();
    const timer = window.setInterval(refreshStatus, 15_000);
    document.addEventListener("visibilitychange", refreshStatus);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refreshStatus);
      statusRead.current?.abort();
      actionWrite.current?.abort();
      statusRead.current = null;
      actionWrite.current = null;
    };
  }, [refreshStatus]);

  const workerConfigured = status?.worker.mode === "signed_in_browser";
  const workerReady = status?.worker.state === "ready";
  const schedulerConfigured = status?.scheduler.configured === true;
  const run = status?.run ?? null;
  const runAction =
    run?.state === "running"
      ? "pause"
      : run?.state === "paused"
        ? "resume"
        : "start";
  const canProbe =
    workerConfigured && status?.worker.state !== "searching" && !run?.current;
  const previewBlocked =
    status?.worker.state === "searching" ||
    run?.state === "running" ||
    Boolean(run?.current);
  const canInspect = workerConfigured && !previewBlocked && pending === null;
  const canControl =
    runAction === "pause"
      ? !!run && run.state === "running"
      : workerReady && schedulerConfigured;

  async function act(action: PendingAction) {
    if (
      actionWrite.current ||
      (action === "probe" ? !canProbe : !canControl || action !== runAction)
    )
      return;
    statusRead.current?.abort();
    statusRead.current = null;
    const request = new AbortController();
    actionWrite.current = request;
    setPending(action);
    setNotice(null);
    try {
      const next =
        action === "probe"
          ? await checkDiscoveryRosterAdminBrowser({ signal: request.signal })
          : await controlDiscoveryRoster({
              data: { action },
              signal: request.signal,
            });
      if (actionWrite.current !== request) return;
      setStatus(next);
      setStatusError(false);
      if (
        action === "probe" &&
        next.worker.lastCheckedAt === status?.worker.lastCheckedAt
      )
        setNotice("새 점검 기록이 없어요. 잠시 후 다시 확인해 주세요.");
    } catch {
      if (actionWrite.current === request)
        setNotice(
          action === "probe"
            ? "수집 브라우저를 점검하지 못했어요. 잠시 후 다시 시도해 주세요."
            : "수집 상태를 바꾸지 못했어요. 잠시 후 다시 시도해 주세요.",
        );
    } finally {
      if (actionWrite.current === request) {
        actionWrite.current = null;
        setPending(null);
      }
    }
  }

  const acceptInspectionStatus = useCallback(
    (next: DiscoveryRosterAdminStatus) => {
      statusRead.current?.abort();
      statusRead.current = null;
      setStatus(next);
      setStatusError(false);
    },
    [],
  );

  const ControlIcon = runAction === "pause" ? Pause : Play;
  const resultVersion = status
    ? `${run?.id ?? "idle"}:${run?.updatedAt ?? ""}`
    : "idle:";
  const controlHint =
    !workerConfigured || !schedulerConfigured
      ? "수집 브라우저와 자동 실행 설정이 필요해요."
      : !workerReady && runAction !== "pause"
        ? "수집 브라우저가 준비된 뒤 시작할 수 있어요."
        : run?.state === "paused"
          ? run.current
            ? "진행 중인 작업이 끝나면 새 작업은 시작하지 않아요."
            : "새 작업은 수집을 재개하면 시작해요."
          : run?.current
            ? null
            : "소스 목록을 확인한 뒤 계정을 한 건씩 수집해요.";

  return (
    <section className="mt-5 space-y-4" aria-labelledby="roster-admin-heading">
      <div className="lens-panel p-4 sm:p-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <span className="grid size-11 shrink-0 place-items-center rounded-full bg-surface-2 text-muted">
              <ListChecks className="size-5" aria-hidden />
            </span>
            <div>
              <h2 id="roster-admin-heading" className="text-base font-semibold">
                팔로잉 목록 수집
              </h2>
              <p className="mt-0.5 text-sm break-keep text-muted">
                개별 조회와 별도의 브라우저에서 소스 계정의 팔로잉 목록과 공개
                지표를 수집해요.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="lens-button lens-button-secondary"
              disabled={!canProbe || pending !== null}
              aria-busy={pending === "probe"}
              onClick={() => void act("probe")}
            >
              {pending === "probe" ? (
                <LoadingIcon />
              ) : (
                <RefreshCw className="size-4" aria-hidden />
              )}
              {pending === "probe" ? "연결 확인 중" : "수집 브라우저 확인"}
            </button>
            <RosterBrowserPreview
              allowed={canInspect}
              blocked={previewBlocked}
              onStatus={acceptInspectionStatus}
            />
          </div>
        </header>
        {previewBlocked ? (
          <p
            id="roster-browser-preview-hint"
            className="mt-3 text-sm break-keep text-muted"
          >
            수집을 일시 중지하고 진행 중인 작업이 끝나면 브라우저 화면을 열 수
            있어요.
          </p>
        ) : null}

        {!status ? (
          <div
            className="mt-5 rounded-md bg-surface-2 p-4 text-sm text-muted"
            role="status"
          >
            {statusError ? (
              <div className="flex flex-wrap items-center gap-3">
                <p>수집 상태를 불러오지 못했어요.</p>
                <button
                  type="button"
                  className="lens-button lens-button-quiet"
                  onClick={() => void refreshStatus()}
                >
                  다시 불러오기
                </button>
              </div>
            ) : (
              <p className="flex items-center gap-2">
                <LoadingIcon /> 수집 상태 불러오는 중
              </p>
            )}
          </div>
        ) : (
          <>
            <dl className="mt-5 grid gap-4 rounded-md bg-surface-2 p-4 sm:grid-cols-3">
              <div>
                <dt className="text-sm text-muted">수집 브라우저</dt>
                <dd
                  className="mt-1 flex items-center gap-2 text-sm font-semibold"
                  aria-live="polite"
                >
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full bg-current",
                      workerReady ? "text-ok" : "text-muted",
                    )}
                    aria-hidden
                  />
                  {workerLabels[status.worker.state]}
                </dd>
                {status.worker.lastCheckedAt ? (
                  <dd className="mt-1 text-sm text-muted">
                    확인 <DateValue value={status.worker.lastCheckedAt} />
                  </dd>
                ) : null}
              </div>
              <div>
                <dt className="text-sm text-muted">자동 실행</dt>
                <dd className="mt-1 text-sm font-semibold">
                  {!schedulerConfigured
                    ? "설정 필요"
                    : status.scheduler.lastTickAt
                      ? "실행 기록 있음"
                      : "첫 실행 확인 대기"}
                </dd>
                {status.scheduler.lastTickAt ? (
                  <dd className="mt-1 text-sm text-muted">
                    최근 확인 <DateValue value={status.scheduler.lastTickAt} />
                  </dd>
                ) : null}
              </div>
              <div>
                <dt className="text-sm text-muted">수집 상태</dt>
                <dd className="mt-1 text-sm font-semibold" aria-live="polite">
                  {run ? runLabels[run.state] : "시작 전"}
                </dd>
                {run?.updatedAt ? (
                  <dd className="mt-1 text-sm text-muted">
                    갱신 <DateValue value={run.updatedAt} />
                  </dd>
                ) : null}
              </div>
            </dl>

            <div className="mt-5 flex flex-wrap items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold">계정 수집 진행</h3>
                {controlHint ? (
                  <p className="mt-1 text-sm break-keep text-muted">
                    {controlHint}
                  </p>
                ) : null}
              </div>
              <button
                type="button"
                className={cn(
                  "lens-button",
                  runAction === "pause"
                    ? "lens-button-secondary"
                    : "lens-button-primary",
                )}
                disabled={!canControl || pending !== null}
                aria-busy={pending === runAction}
                onClick={() => void act(runAction)}
              >
                {pending === runAction ? (
                  <LoadingIcon />
                ) : (
                  <ControlIcon className="size-4" aria-hidden />
                )}
                {pending === runAction
                  ? busyLabels[runAction]
                  : actionLabels[runAction]}
              </button>
            </div>

            {run?.current ? (
              <p className="mt-3 text-sm font-medium wrap-anywhere">
                @{run.current.username}{" "}
                {run.current.kind === "following"
                  ? "팔로잉 목록 확인 중"
                  : "공개 지표 수집 중"}
              </p>
            ) : null}
            {run?.message ? (
              <p className="mt-2 text-sm break-keep text-muted">
                {run.message}
              </p>
            ) : null}
            {run ? <RosterQueueProgress run={run} /> : null}
            <RosterSources sources={run?.sources ?? []} />
            {statusError ? (
              <p className="mt-3 text-sm text-muted" role="status">
                상태를 갱신하지 못했어요. 마지막 확인 정보를 표시합니다.
              </p>
            ) : null}
            {notice ? (
              <p className="mt-3 text-sm text-muted" role="status">
                {notice}
              </p>
            ) : null}
          </>
        )}
      </div>
      <RosterResults version={resultVersion} />
    </section>
  );
}

type BrowserPreview = Awaited<
  ReturnType<typeof inspectDiscoveryRosterAdminBrowser>
>["preview"];
const previewDetails: Record<BrowserPreview["state"], string> = {
  ready: "수집 브라우저가 준비되어 있어요.",
  needs_login: "운영 브라우저에서 Instagram 로그인을 확인해 주세요.",
  restricted: "Instagram이 수집 브라우저의 접근을 제한하고 있어요.",
  account_not_eligible: "수집 브라우저에 연결한 조회 계정을 확인해 주세요.",
  offline: "수집 브라우저의 접속 상태를 확인하지 못했어요.",
};
const previewTimes = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short",
  timeStyle: "medium",
});

function RosterBrowserPreview({
  allowed,
  blocked,
  onStatus,
}: {
  allowed: boolean;
  blocked: boolean;
  onStatus: (status: DiscoveryRosterAdminStatus) => void;
}) {
  const [open, setOpen] = useState(false);
  const [lastCapture, setLastCapture] = useState<{
    preview: BrowserPreview;
    checkedAt: string;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  async function capture() {
    if (!allowed || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const response = await inspectDiscoveryRosterAdminBrowser({
        signal: controller.signal,
      });
      if (request.current !== controller || controller.signal.aborted) return;
      onStatus(response.status);
      setLastCapture({
        preview: response.preview,
        checkedAt: new Date().toISOString(),
      });
    } catch {
      if (request.current === controller && !controller.signal.aborted) {
        setFailed(true);
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
      }
    }
  }

  function changeOpen(next: boolean) {
    if (next) {
      if (!allowed || open) return;
      setOpen(true);
      void capture();
      return;
    }
    request.current?.abort();
    request.current = null;
    setLastCapture(null);
    setLoading(false);
    setFailed(false);
    setOpen(false);
  }

  const preview = lastCapture?.preview;
  return (
    <Dialog.Root open={open} onOpenChange={changeOpen}>
      <Dialog.Trigger asChild>
        <button
          type="button"
          className="lens-button lens-button-secondary"
          disabled={!allowed}
          aria-describedby={blocked ? "roster-browser-preview-hint" : undefined}
        >
          <Monitor className="size-4" aria-hidden /> 수집 브라우저 열기
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="lens-overlay z-[60]" />
        <Dialog.Content className="lens-sheet fixed inset-x-0 bottom-0 z-[61] mx-auto flex max-h-[calc(100dvh-1rem)] w-full max-w-4xl flex-col overflow-hidden rounded-b-none outline-none sm:inset-0 sm:m-auto sm:h-fit sm:max-h-[calc(100dvh-2rem)] sm:w-[calc(100%-2rem)] sm:rounded-xl">
          <header className="flex shrink-0 items-start justify-between gap-3 border-b border-border p-4 sm:px-6">
            <div className="min-w-0">
              <Dialog.Title className="text-lg leading-tight font-semibold">
                브라우저 화면 · 읽기 전용
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-sm break-keep text-muted">
                확인 시점의 화면이에요. 이 창에서는 브라우저를 조작할 수 없어요.
              </Dialog.Description>
            </div>
            <Dialog.Close
              className="lens-icon-button shrink-0"
              aria-label="브라우저 화면 닫기"
            >
              <X className="size-5" aria-hidden />
            </Dialog.Close>
          </header>

          <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 sm:px-6">
            {lastCapture && preview ? (
              <div className="rounded-md bg-surface-2 p-3" aria-live="polite">
                <p className="flex items-center gap-2 text-sm font-semibold">
                  <span
                    className={cn(
                      "size-2 shrink-0 rounded-full bg-current",
                      preview.state === "ready" ? "text-ok" : "text-danger",
                    )}
                    aria-hidden
                  />
                  {workerLabels[preview.state]}
                </p>
                <p className="mt-1 text-sm break-keep text-muted">
                  {previewDetails[preview.state]}
                </p>
                <p className="mt-1 text-sm text-muted tabular-nums">
                  확인 시각{" "}
                  <time dateTime={lastCapture.checkedAt}>
                    {previewTimes.format(new Date(lastCapture.checkedAt))}
                  </time>
                </p>
              </div>
            ) : null}
            {failed ? (
              <p
                className="rounded-md bg-surface-2 p-3 text-sm break-keep text-muted"
                role="status"
              >
                화면을 가져오지 못했어요.{" "}
                {lastCapture
                  ? "마지막으로 확인한 결과를 표시하고 있어요."
                  : "잠시 후 다시 시도해 주세요."}
              </p>
            ) : null}
            {preview?.image ? (
              <div className="overflow-hidden rounded-md border border-border bg-surface-2">
                <img
                  alt="수집 브라우저의 읽기 전용 화면"
                  className="mx-auto block max-h-[58dvh] w-full object-contain select-none"
                  decoding="async"
                  draggable={false}
                  src={`data:image/jpeg;base64,${preview.image}`}
                  onError={() => {
                    setLastCapture((prior) =>
                      prior === lastCapture && prior
                        ? {
                            ...prior,
                            preview: { ...prior.preview, image: null },
                          }
                        : prior,
                    );
                  }}
                />
              </div>
            ) : loading && !lastCapture ? (
              <p
                className="flex min-h-32 items-center justify-center gap-2 rounded-md bg-surface-2 px-3 text-sm text-muted"
                role="status"
              >
                <LoadingIcon /> 화면을 가져오는 중이에요.
              </p>
            ) : lastCapture ? (
              <p className="flex min-h-24 items-center justify-center rounded-md border border-border px-3 text-sm break-keep text-muted">
                표시할 수 있는 화면이 없어요.
              </p>
            ) : null}
            {blocked ? (
              <p className="text-sm break-keep text-muted">
                수집을 일시 중지하고 진행 중인 작업이 끝난 뒤 다시 확인할 수
                있어요.
              </p>
            ) : null}
          </div>
          <footer className="flex shrink-0 justify-end gap-2 border-t border-border px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
            <button
              type="button"
              className="lens-button lens-button-secondary"
              disabled={!allowed && !loading}
              aria-disabled={loading || undefined}
              aria-busy={loading}
              onClick={() => void capture()}
            >
              {loading ? (
                <LoadingIcon />
              ) : (
                <RefreshCw className="size-4" aria-hidden />
              )}
              {loading ? "화면 확인 중" : "화면 새로고침"}
            </button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function LoadingIcon() {
  return (
    <LoaderCircle
      className="size-4 shrink-0 motion-safe:animate-spin"
      aria-hidden
    />
  );
}

function DateValue({ value }: { value: string | null }) {
  const timestamp = value ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) ? (
    <time dateTime={value ?? undefined}>{times.format(timestamp)}</time>
  ) : (
    "—"
  );
}

function RosterQueueProgress({ run }: { run: RosterRun }) {
  const { total, done, failed, skipped, queued, running } = run.progress;
  const finished = done + skipped + failed;
  const groups = [
    ["완료", done],
    ["처리 중", running],
    ["대기", queued],
    ["건너뜀", skipped],
    ["실패", failed],
  ] as const;
  return (
    <div className="mt-4 rounded-md border border-border p-3.5 sm:p-4">
      {total > 0 ? (
        <>
          <p className="text-sm font-semibold tabular-nums">
            {counts.format(total)}개 중 {counts.format(finished)}개 처리
          </p>
          <progress
            className="mt-2 block h-2 w-full overflow-hidden rounded-full bg-surface-2 accent-accent [&::-webkit-progress-bar]:bg-surface-2 [&::-webkit-progress-value]:bg-accent [&::-moz-progress-bar]:bg-accent"
            max={total}
            value={Math.min(finished, total)}
            aria-label="대상 계정 처리 수"
            aria-valuetext={`${counts.format(total)}개 중 ${counts.format(finished)}개 처리`}
          />
        </>
      ) : (
        <p className="text-sm text-muted">아직 등록된 대상 계정이 없어요.</p>
      )}
      <dl className="mt-3 grid grid-cols-3 gap-x-3 gap-y-2 sm:grid-cols-5">
        {groups.map(([label, value]) => (
          <div key={label}>
            <dt className="text-sm text-muted">{label}</dt>
            <dd className="text-base font-semibold tabular-nums">
              {counts.format(value)}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function RosterSources({ sources }: { sources: RosterSource[] }) {
  const byUsername = new Map(
    sources.map((source) => [source.username, source]),
  );
  return (
    <div className="mt-5">
      <h3 className="text-sm font-semibold">소스 계정</h3>
      <ul className="mt-2 grid gap-2 sm:grid-cols-3">
        {DISCOVERY_ROSTER_SOURCES.map((username) => {
          const source = byUsername.get(username);
          const found = source?.found ?? null;
          const expected = source?.expected ?? null;
          return (
            <li
              key={username}
              className="min-w-0 rounded-md border border-border p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <p className="text-sm font-semibold wrap-anywhere">
                  @{username}
                </p>
                <span
                  className={cn(
                    "rounded-full bg-surface-2 px-2 py-0.5 text-sm font-medium",
                    source?.state === "failed"
                      ? "text-danger"
                      : source?.state === "running"
                        ? "text-accent-ink"
                        : "text-muted",
                  )}
                >
                  {source ? taskLabels[source.state] : "시작 전"}
                </span>
              </div>
              <p className="mt-2 text-sm text-muted tabular-nums">
                {found === null
                  ? "확인한 계정 수 —"
                  : expected === null
                    ? `팔로잉 ${counts.format(found)}개 확인`
                    : `팔로잉 ${counts.format(expected)}개 중 ${counts.format(found)}개 확인`}
              </p>
              {source?.message ? (
                <p className="mt-1 text-sm break-keep text-muted">
                  {source.message}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const initialQuery: RosterResultQuery = {
  query: "",
  page: 1,
  sort: "updatedAt",
  direction: "desc",
};
type ResultsRead = {
  requestKey: string;
  criteriaKey: string;
  criteria: RosterResultQuery;
  data: RosterAccountPage;
};

function RosterResults({ version }: { version: string }) {
  const [draft, setDraft] = useState("");
  const [criteria, setCriteria] = useState(initialQuery);
  const [read, setRead] = useState<ResultsRead | null>(null);
  const [failedRequest, setFailedRequest] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const criteriaKey = JSON.stringify(criteria);
  const requestKey = JSON.stringify([criteriaKey, retry, version]);

  useEffect(() => {
    const controller = new AbortController();
    void listDiscoveryRosterAdminResults({
      data: criteria,
      signal: controller.signal,
    })
      .then((data) => {
        if (!controller.signal.aborted) {
          setRead({ requestKey, criteriaKey, criteria, data });
          setFailedRequest(null);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailedRequest(requestKey);
      });
    return () => controller.abort();
  }, [criteria, criteriaKey, requestKey]);

  const current = read?.criteria.query === criteria.query ? read : null;
  const page = current?.data;
  const failed = failedRequest === requestKey;
  const loading = !failed && current?.requestKey !== requestKey;
  const movingPage = loading && current?.criteriaKey !== criteriaKey;
  const totalPages = page
    ? Math.max(1, Math.ceil(page.total / page.pageSize))
    : 1;

  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const query = draft.trim().toLowerCase().replace(/^@/, "");
    setCriteria((previous) =>
      previous.query === query && previous.page === 1
        ? previous
        : { ...previous, query, page: 1 },
    );
  }

  function sort(column: RosterResultQuery["sort"]) {
    setCriteria((previous) => ({
      ...previous,
      page: 1,
      sort: column,
      direction:
        previous.sort === column
          ? previous.direction === "asc"
            ? "desc"
            : "asc"
          : column === "username"
            ? "asc"
            : "desc",
    }));
  }

  return (
    <section
      className="lens-panel min-w-0 p-4 sm:p-6"
      aria-labelledby="roster-results-heading"
    >
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h3 id="roster-results-heading" className="text-base font-semibold">
            수집 결과
          </h3>
          <p className="mt-1 text-sm text-muted">
            {page
              ? `계정 ${counts.format(page.total)}개 · 시각은 KST 기준`
              : "계정별 처리 상태와 마지막으로 확인된 공개 지표"}
          </p>
        </div>
        <form
          role="search"
          className="flex w-full min-w-0 items-center gap-2 sm:max-w-xs"
          onSubmit={search}
        >
          <label className="sr-only" htmlFor="roster-result-search">
            인스타그램 아이디 검색
          </label>
          <input
            id="roster-result-search"
            type="search"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder="@아이디"
            maxLength={31}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="lens-field min-w-0 flex-1"
          />
          <button
            type="submit"
            className="lens-button lens-button-secondary shrink-0"
          >
            <Search className="size-4" aria-hidden /> 검색
          </button>
        </form>
      </header>
      {failed ? (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-md bg-surface-2 px-3 py-2 text-sm text-muted">
          <p role="status">
            {page
              ? "결과를 갱신하지 못했어요. 마지막 결과를 표시합니다."
              : "수집 결과를 불러오지 못했어요."}
          </p>
          <button
            type="button"
            className="lens-button lens-button-quiet"
            onClick={() => setRetry((value) => value + 1)}
          >
            다시 불러오기
          </button>
        </div>
      ) : null}
      {loading && !page ? (
        <p
          role="status"
          className="mt-4 flex items-center gap-2 rounded-md bg-surface-2 p-4 text-sm text-muted"
        >
          <LoadingIcon /> 수집 결과 불러오는 중
        </p>
      ) : page?.rows.length ? (
        <>
          <RosterResultsTable
            rows={page.rows}
            criteria={current?.criteria ?? criteria}
            onSort={sort}
          />
          {totalPages > 1 ? (
            <nav
              className="mt-4 flex flex-wrap items-center justify-between gap-2"
              aria-label="수집 결과 페이지"
            >
              <button
                type="button"
                className="lens-button lens-button-secondary"
                disabled={page.page <= 1}
                aria-disabled={movingPage || undefined}
                onClick={() => {
                  if (movingPage) return;
                  setCriteria((previous) => ({
                    ...previous,
                    page: Math.max(1, page.page - 1),
                  }));
                }}
              >
                <ArrowLeft className="size-4" aria-hidden /> 이전
              </button>
              <p className="text-sm font-medium text-muted tabular-nums">
                <span className="sr-only">현재 페이지 </span>
                {counts.format(page.page)} / {counts.format(totalPages)}
              </p>
              <button
                type="button"
                className="lens-button lens-button-secondary"
                disabled={page.page >= totalPages}
                aria-disabled={movingPage || undefined}
                onClick={() => {
                  if (movingPage) return;
                  setCriteria((previous) => ({
                    ...previous,
                    page: page.page + 1,
                  }));
                }}
              >
                다음 <ArrowRight className="size-4" aria-hidden />
              </button>
            </nav>
          ) : null}
        </>
      ) : page ? (
        <div className="mt-4 flex flex-wrap items-center gap-2 rounded-md bg-surface-2 p-4 text-sm text-muted">
          <p>
            {criteria.query
              ? "일치하는 계정이 없어요."
              : "아직 수집된 계정이 없어요."}
          </p>
          {criteria.query ? (
            <button
              type="button"
              className="lens-button lens-button-quiet"
              onClick={() => {
                setDraft("");
                setCriteria((previous) => ({
                  ...previous,
                  query: "",
                  page: 1,
                }));
              }}
            >
              검색 지우기
            </button>
          ) : page.page > 1 ? (
            <button
              type="button"
              className="lens-button lens-button-quiet"
              onClick={() =>
                setCriteria((previous) => ({ ...previous, page: 1 }))
              }
            >
              첫 페이지로
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

const metricColumns = [
  ["followers", "팔로워"],
  ["posts", "게시물"],
  ["likes", "좋아요"],
  ["comments", "댓글"],
  ["views", "조회수"],
] as const;

function RosterResultsTable({
  rows,
  criteria,
  onSort,
}: {
  rows: RosterAccount[];
  criteria: RosterResultQuery;
  onSort: (column: RosterResultQuery["sort"]) => void;
}) {
  function sortHeading(
    label: string,
    key: RosterResultQuery["sort"],
    left = false,
  ) {
    const active = criteria.sort === key;
    const Icon = active
      ? criteria.direction === "asc"
        ? ArrowUp
        : ArrowDown
      : ArrowUpDown;
    return (
      <th
        key={key}
        scope="col"
        aria-sort={
          active
            ? criteria.direction === "asc"
              ? "ascending"
              : "descending"
            : undefined
        }
        className={cn(
          "font-medium whitespace-nowrap",
          left
            ? "sticky left-0 z-10 border-r border-border bg-surface-2 text-left"
            : "text-right",
        )}
      >
        <button
          type="button"
          className={cn(
            "inline-flex min-h-11 items-center gap-1 px-3 py-2 hover:text-fg focus-visible:outline-offset-[-2px]",
            active && "font-semibold text-fg",
          )}
          onClick={() => onSort(key)}
        >
          {label} <Icon className="size-3.5" aria-hidden />
        </button>
      </th>
    );
  }
  return (
    <div
      className="mt-4 overflow-x-auto overscroll-x-contain rounded-md border border-border focus-visible:outline-2 focus-visible:outline-offset-2"
      tabIndex={0}
      role="region"
      aria-label="계정별 수집 결과 표"
      data-lens-swipe-ignore
    >
      <table className="w-full border-separate border-spacing-0 text-sm">
        <caption className="sr-only">계정별 수집 상태와 공개 지표</caption>
        <thead className="bg-surface-2 text-muted">
          <tr>
            {sortHeading("아이디", "username", true)}
            {metricColumns.map(([key, label]) => sortHeading(label, key))}
            <th
              className="px-3 py-2 text-right font-medium whitespace-nowrap"
              scope="col"
            >
              분석 공개도
            </th>
            <th
              className="px-3 py-2 text-right font-medium whitespace-nowrap"
              scope="col"
            >
              처리 시각
            </th>
            {sortHeading("데이터 갱신", "updatedAt")}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const coverage = row.metrics?.analysisCoverage;
            return (
              <tr key={row.username}>
                <th
                  scope="row"
                  className="sticky left-0 z-10 w-32 max-w-36 min-w-32 border-t border-r border-border bg-surface px-3 py-2.5 text-left font-semibold"
                >
                  <span className="block wrap-anywhere">@{row.username}</span>
                  <span
                    className={cn(
                      "block font-normal",
                      row.state === "failed" ? "text-danger" : "text-muted",
                    )}
                  >
                    {taskLabels[row.state]}
                  </span>
                </th>
                {metricColumns.map(([key]) => (
                  <td
                    key={key}
                    className="border-t border-border px-3 py-2.5 text-right whitespace-nowrap tabular-nums"
                  >
                    <CountValue value={row.metrics?.[key]} />
                  </td>
                ))}
                <td className="border-t border-border px-3 py-2.5 text-right whitespace-nowrap tabular-nums">
                  {coverage != null && Number.isFinite(coverage)
                    ? percentages.format(coverage)
                    : "—"}
                </td>
                <td className="border-t border-border px-3 py-2.5 text-right whitespace-nowrap text-muted tabular-nums">
                  <DateValue value={row.lastAttemptAt} />
                </td>
                <td className="border-t border-border px-3 py-2.5 text-right whitespace-nowrap text-muted tabular-nums">
                  <DateValue value={row.updatedAt} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function CountValue({ value }: { value?: number | null }) {
  return value != null && Number.isFinite(value) ? counts.format(value) : "—";
}
