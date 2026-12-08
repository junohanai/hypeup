import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
} from "react";
import { Link, createFileRoute, useRouter } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Camera,
  LoaderCircle,
  Plus,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { ExplorerAnalysisProgress } from "@/components/explorer-analysis-progress";
import { ExplorerBatch } from "@/components/explorer-batch";
import {
  AddToComparison,
  ExplorerCompareLink,
  ExplorerGallery,
} from "@/components/explorer-gallery";
import { ExplorerBenchmark } from "@/components/explorer-benchmark";
import { ExplorerPerformance } from "@/components/explorer-performance";
import { LogoMark, Wordmark } from "@/components/logo";
import { LENS_PUBLIC_ORIGIN } from "@/lib/hypeup/public-origin";
import { getExplorerBatchCache } from "@/lib/instagram/discovery-batch-api";
import type { DiscoveryRecentCreator } from "@/lib/instagram/discovery-gallery";
import { getExplorerGallery } from "@/lib/instagram/discovery-gallery-api";
import { summarizeDiscovery } from "@/lib/instagram/discovery-metrics";
import { streamDiscoverySearch } from "@/lib/instagram/discovery-stream-client";
import {
  DISCOVERY_COMPARISON_LIMIT,
  DISCOVERY_QUERY_LENGTH,
  instagramProfileUrl,
  normalizeInstagramHandle,
  type DiscoveryAnalysis,
  type DiscoveryItem,
  type DiscoveryProgress,
  type DiscoveryResponse,
  type DiscoveryResult,
} from "@/lib/instagram/discovery";
import { cn } from "@/lib/utils";
import "./explorer.css";

export const Route = createFileRoute("/explore")({
  validateSearch: (search: Record<string, unknown>): { creator?: string } => {
    const creator =
      typeof search.creator === "string" && search.creator.length <= 30
        ? normalizeInstagramHandle(search.creator)
        : null;
    return creator ? { creator } : {};
  },
  loaderDeps: ({ search }) => ({ creator: search.creator }),
  loader: ({ deps }) => getExplorerGallery({ data: deps }),
  head: () => ({
    meta: [
      { title: "Creator Explorer · Lens" },
      {
        name: "description",
        content:
          "인스타그램 아이디로 크리에이터의 계정과 콘텐츠를 분석해 보세요.",
      },
    ],
    links: [{ rel: "canonical", href: `${LENS_PUBLIC_ORIGIN}/explore` }],
  }),
  component: ExploreRoute,
});

const integer = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 0 });
const decimal = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 2,
});
const analysisDate = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "Asia/Seoul",
});
const profileStage = { title: "프로필을 확인하고 있어요", fill: 18 };
const searchStages = {
  connecting: profileStage,
  profile: profileStage,
  collecting: { title: "콘텐츠 지표를 모으고 있어요", fill: 56 },
  summarizing: { title: "분석 결과를 정리하고 있어요", fill: 94 },
} satisfies Record<DiscoveryProgress["stage"], { title: string; fill: number }>;

type ActiveSearch = Pick<DiscoveryProgress, "stage" | "retrying">;

type SavedAnalysis = Extract<DiscoveryResponse, { ok: true }>;
type CompareSelection = {
  handles: string[];
  message: string;
  onToggle: (username: string) => void;
};

function ExploreRoute() {
  const { creator } = Route.useSearch();
  const { recent, nextCursor, analysis } = Route.useLoaderData();
  const gallery = useGalleryPagination(recent, nextCursor);
  const [compareSelection, setCompareSelection] = useState({
    handles: [] as string[],
    message: "",
  });

  function toggleCompare(username: string) {
    setCompareSelection(({ handles }) => {
      if (handles.includes(username)) {
        return {
          handles: handles.filter((item) => item !== username),
          message: "",
        };
      }
      if (handles.length >= DISCOVERY_COMPARISON_LIMIT) {
        return {
          handles,
          message: `한 번에 최대 ${DISCOVERY_COMPARISON_LIMIT}명까지 비교할 수 있어요.`,
        };
      }
      return { handles: [...handles, username], message: "" };
    });
  }

  return (
    <Explore
      key={creator ? `creator:${creator}` : "gallery"}
      creator={creator}
      gallery={gallery}
      initialAnalysis={analysis}
      compare={{ ...compareSelection, onToggle: toggleCompare }}
    />
  );
}

type GalleryPageState = {
  origin: string;
  creators: DiscoveryRecentCreator[];
  nextCursor: string | null;
  visited: Set<string>;
  autoLoads: number;
  state: "ready" | "loading" | "error";
};

const galleryAutoLoadLimit = 2;

function appendUniqueCreators(
  existing: readonly DiscoveryRecentCreator[],
  incoming: readonly DiscoveryRecentCreator[],
) {
  const usernames = new Set(existing.map(({ username }) => username));
  return [
    ...existing,
    ...incoming.filter(({ username }) => {
      if (usernames.has(username)) return false;
      usernames.add(username);
      return true;
    }),
  ];
}

function useGalleryPagination(
  initial: DiscoveryRecentCreator[],
  origin: string | null,
) {
  const [paging, setPaging] = useState<GalleryPageState | null>(null);
  const request = useRef<{
    controller: AbortController;
    origin: string;
  } | null>(null);
  const current = paging?.origin === origin ? paging : null;
  const cursor = current ? current.nextCursor : origin;
  const loading = current?.state === "loading";
  const error = current?.state === "error";
  const canAutoLoad =
    !loading && !error && (current?.autoLoads ?? 0) < galleryAutoLoadLimit;
  const creators = useMemo(
    () => (current ? appendUniqueCreators(initial, current.creators) : initial),
    [initial, current],
  );

  // Keep appended pages for back navigation in the same gallery, but stop
  // pending reads if the route leaves this cursor lineage.
  useEffect(
    () => () => {
      const previous = request.current;
      if (!previous || previous.origin !== origin) return;
      previous.controller.abort();
      request.current = null;
      setPaging((state) =>
        state?.origin === origin && state.state === "loading"
          ? { ...state, state: "ready" }
          : state,
      );
    },
    [origin],
  );

  const loadMore = useCallback(
    async (automatic: boolean) => {
      if (!origin || !cursor || request.current || (automatic && !canAutoLoad))
        return;
      const controller = new AbortController();
      const active = { controller, origin };
      request.current = active;
      setPaging((previous) =>
        previous?.origin === origin
          ? { ...previous, state: "loading" }
          : {
              origin,
              creators: [],
              nextCursor: cursor,
              visited: new Set(),
              autoLoads: 0,
              state: "loading",
            },
      );
      try {
        const page = await getExplorerGallery({
          data: { cursor },
          signal: controller.signal,
        });
        if (request.current !== active || controller.signal.aborted) return;
        setPaging((previous) => {
          if (previous?.origin !== origin) return previous;
          const visited = new Set(previous.visited).add(cursor);
          return {
            ...previous,
            creators: appendUniqueCreators(previous.creators, page.recent),
            nextCursor:
              page.nextCursor && !visited.has(page.nextCursor)
                ? page.nextCursor
                : null,
            visited,
            autoLoads: previous.autoLoads + Number(automatic),
            state: "ready",
          };
        });
      } catch {
        if (request.current !== active || controller.signal.aborted) return;
        setPaging((previous) =>
          previous?.origin === origin
            ? { ...previous, state: "error" }
            : previous,
        );
      } finally {
        if (request.current === active) request.current = null;
      }
    },
    [canAutoLoad, cursor, origin],
  );

  return { creators, hasMore: !!cursor, loading, error, canAutoLoad, loadMore };
}

function Explore({
  creator,
  gallery,
  initialAnalysis,
  compare,
}: {
  creator?: string;
  gallery: ReturnType<typeof useGalleryPagination>;
  initialAnalysis: SavedAnalysis | null;
  compare: CompareSelection;
}) {
  const router = useRouter();
  const [input, setInput] = useState(creator ? `@${creator}` : "");
  const [response, setResponse] = useState<DiscoveryResponse | null>(
    initialAnalysis,
  );
  const [animateOverview, setAnimateOverview] = useState(!initialAnalysis);
  const [showExpired, setShowExpired] = useState(
    Boolean(creator && !initialAnalysis),
  );
  const [activeSearch, setActiveSearch] = useState<ActiveSearch | null>(null);
  const [requestKind, setRequestKind] = useState<"search" | "refresh" | null>(
    null,
  );
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchDraft, setBatchDraft] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const busy = requestKind !== null;
  const hasResult = response?.ok === true;
  const stage = activeSearch ? searchStages[activeSearch.stage] : null;
  const stageTitle = activeSearch?.retrying
    ? "프로필을 다시 불러오고 있어요"
    : stage?.title;

  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current || batchOpen) return;
    const username = normalizeInstagramHandle(input);
    if (!username) {
      setResponse({
        ok: false,
        error: "인스타그램 아이디나 프로필 링크를 확인해 주세요.",
      });
      return;
    }
    event.currentTarget.querySelector("input")?.blur();
    await lookup(username, "search");
  }

  function toggleBatch() {
    if (!batchOpen && batchDraft === null) setBatchDraft(input);
    setBatchOpen(!batchOpen);
  }

  async function lookup(username: string, kind: "search" | "refresh") {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRequestKind(kind);
    setRefreshError(null);
    setShowExpired(false);
    if (kind === "search") setResponse(null);

    function receive(result: DiscoveryResponse) {
      if (request.current !== controller) return;
      if (!result.ok && kind === "refresh" && result.reason !== "private") {
        setRefreshError(result.error);
      } else {
        if (result.ok) setAnimateOverview(true);
        setResponse(result);
      }
    }

    try {
      const result = await streamDiscoverySearch(
        username,
        ({ stage, retrying }) => {
          if (request.current !== controller) return;
          setActiveSearch((current) =>
            current?.stage === stage && current.retrying === retrying
              ? current
              : { stage, retrying },
          );
        },
        controller.signal,
        { refresh: kind === "refresh" },
      );
      receive(result);
    } catch {
      receive({
        ok: false,
        username,
        error: "조회가 지연되고 있어요. 잠시 후 다시 시도해 주세요.",
      });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setRequestKind(null);
        setActiveSearch(null);
      }
    }
  }

  return (
    <div className="creator-explorer min-h-dvh">
      <header className="explorer-masthead explorer-width">
        <Link to="/" aria-label="Lens 홈" className="explorer-wordmark">
          <LogoMark className="size-8" />
          <Wordmark />
        </Link>
        <div className="explorer-masthead-actions">
          {creator ? (
            <Link
              to="/explore"
              search={{}}
              className="explorer-link"
              preload={false}
            >
              <ArrowLeft className="size-4" aria-hidden /> 탐색으로
            </Link>
          ) : hasResult ? (
            <button
              type="button"
              className="explorer-link"
              disabled={busy}
              onClick={() => {
                setBatchOpen(false);
                setResponse(null);
                setInput("");
                void router.invalidate({
                  filter: (match) => match.routeId === Route.id,
                });
              }}
            >
              <ArrowLeft className="size-4" aria-hidden /> 탐색으로
            </button>
          ) : (
            <Link to="/" className="explorer-link">
              Lens 홈 <ArrowUpRight className="size-4" aria-hidden />
            </Link>
          )}
        </div>
      </header>

      <main className="explorer-width pb-20">
        <section
          className={cn(
            "explorer-search",
            hasResult && "explorer-search-compact",
          )}
          aria-labelledby="explore-title"
        >
          <div className="explorer-search-heading">
            <h1 id="explore-title" className="explorer-title">
              Creator <span>Explorer</span>
            </h1>
            {!hasResult ? (
              <p>
                인스타그램 아이디나 프로필 링크로 계정과 콘텐츠를 분석해 보세요.
              </p>
            ) : null}
          </div>
          <form
            role="search"
            onSubmit={search}
            aria-busy={busy}
            className="explorer-search-form"
          >
            <label className="explorer-search-field">
              <Search className="size-[18px] shrink-0" aria-hidden />
              <span className="sr-only">
                인스타그램 아이디 또는 프로필 링크
              </span>
              <input
                type="search"
                placeholder="@아이디 또는 프로필 링크"
                value={input}
                onChange={(event) => setInput(event.target.value)}
                maxLength={DISCOVERY_QUERY_LENGTH}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={batchOpen}
                required
              />
            </label>
            <button
              type="button"
              className="explorer-search-batch-button"
              aria-label={batchOpen ? "연속 조회 닫기" : "연속 조회 열기"}
              aria-controls="explorer-inline-batch"
              aria-expanded={batchOpen}
              disabled={busy}
              onClick={toggleBatch}
            >
              {batchOpen ? (
                <X size={19} aria-hidden="true" />
              ) : (
                <Plus size={20} aria-hidden="true" />
              )}
            </button>
            <button
              type="submit"
              disabled={busy || batchOpen}
              className="explorer-search-button"
            >
              {busy ? (
                "조회 중"
              ) : (
                <>
                  검색 <ArrowRight className="size-4" aria-hidden />
                </>
              )}
            </button>
          </form>
          {!hasResult ? (
            <div className="explorer-search-art" aria-hidden />
          ) : null}
        </section>
        <div
          id="explorer-inline-batch"
          className="explorer-inline-batch"
          hidden={!batchOpen}
        >
          {batchDraft !== null ? (
            <InlineBatch initialDraft={batchDraft} visible={batchOpen} />
          ) : null}
        </div>

        {showExpired ? (
          <p className="explorer-search-error" role="status">
            이 계정의 저장된 분석이 없어요. 검색하면 새로 분석할 수 있어요.
          </p>
        ) : null}
        {response?.ok === false ? (
          <div className="explorer-search-error" role="status">
            <p>{response.error}</p>
            {response.username ? (
              <InstagramLink href={instagramProfileUrl(response.username)}>
                Instagram에서 열기
              </InstagramLink>
            ) : null}
          </div>
        ) : null}
        {response?.ok ? (
          <ExplorerResults
            key={response.result.username}
            result={response.result}
            analysis={response.analysis}
            benchmark={response.benchmark}
            animateOverview={animateOverview}
            busy={busy || batchOpen}
            refreshing={requestKind === "refresh"}
            refreshError={refreshError}
            onRefresh={() => void lookup(response.result.username, "refresh")}
            compare={compare}
          />
        ) : null}
        {!hasResult ? (
          <ExplorerGallery
            {...gallery}
            canAutoLoad={gallery.canAutoLoad && !busy && !batchOpen}
            selection={compare.handles}
            onToggleCompare={compare.onToggle}
          />
        ) : null}
        {compare.message ? (
          <p className="explorer-selection-notice" role="status">
            {compare.message}
          </p>
        ) : null}
      </main>
      <p className="sr-only" role="status" aria-atomic="true">
        {stageTitle ?? (hasResult ? "분석 결과가 준비됐어요." : "")}
      </p>
      {stage && stageTitle ? (
        <ExplorerAnalysisProgress title={stageTitle} fill={stage.fill} />
      ) : null}
    </div>
  );
}

function InlineBatch({
  initialDraft,
  visible,
}: {
  initialDraft: string;
  visible: boolean;
}) {
  const [batch, setBatch] = useState<{
    selection: string;
    initial: SavedAnalysis[];
  }>({
    selection: "",
    initial: [],
  });
  const preflight = useRef<AbortController | null>(null);

  useEffect(() => () => preflight.current?.abort(), []);

  async function loadSelection(usernames: string[]) {
    preflight.current?.abort();
    const controller = new AbortController();
    preflight.current = controller;
    try {
      const initial = usernames.length
        ? await getExplorerBatchCache({
            data: { usernames },
            signal: controller.signal,
          })
        : [];
      if (!controller.signal.aborted)
        setBatch({ selection: usernames.join(","), initial });
    } finally {
      if (preflight.current === controller) preflight.current = null;
    }
  }

  return (
    <ExplorerBatch
      {...batch}
      embedded
      visible={visible}
      initialDraft={initialDraft}
      onSelectionChange={loadSelection}
    />
  );
}

function InstagramLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="explorer-link"
    >
      {children} <ArrowUpRight className="size-4 shrink-0" aria-hidden />
    </a>
  );
}

type ReportMetric = {
  label: string;
  value: number | null;
  format?: (value: number) => string;
  description?: string;
};

function createOverview(
  result: DiscoveryResult,
  summary: ReturnType<typeof summarizeDiscovery>,
): ReportMetric[] {
  return [
    { label: "팔로워", value: result.followers },
    { label: "좋아요 합계", value: summary.likes.total },
    { label: "댓글 합계", value: summary.comments.total },
    { label: "조회수 합계", value: summary.views.total },
    {
      label: "ROP (게시물당 반응률)",
      value: summary.reactionsPerFollower,
      format: formatReactionRate,
      description:
        "좋아요와 댓글이 모두 확인된 콘텐츠의 평균 반응을 팔로워 수로 나눈 Lens 지표",
    },
    {
      label: "평균 좋아요",
      value: summary.likesPerPost,
      format: decimal.format,
    },
    {
      label: "평균 댓글",
      value: summary.commentsPerPost,
      format: decimal.format,
    },
  ];
}

function formatReactionRate(value: number) {
  return value > 0 && value < 0.0001 ? "<0.01%" : percent.format(value);
}

const metricStaggerMs = 72;
const metricRevealMs = 920;

function useMetricReveal(count: number, animate: boolean) {
  const duration = metricRevealMs + Math.max(0, count - 1) * metricStaggerMs;
  const [elapsed, setElapsed] = useState(() =>
    !animate ||
    (typeof window !== "undefined" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches)
      ? duration
      : 0,
  );

  useEffect(() => {
    if (!animate) return;
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
    let frame = 0;
    let start: number | undefined;

    function advance(now: number) {
      start ??= now;
      const time = Math.min(now - start, duration);
      setElapsed(time);
      if (time < duration) frame = window.requestAnimationFrame(advance);
    }

    function revealImmediately() {
      if (!preference.matches) return;
      window.cancelAnimationFrame(frame);
      setElapsed(duration);
    }

    if (preference.matches) revealImmediately();
    else frame = window.requestAnimationFrame(advance);
    preference.addEventListener("change", revealImmediately);

    return () => {
      window.cancelAnimationFrame(frame);
      preference.removeEventListener("change", revealImmediately);
    };
  }, [animate, duration]);

  return elapsed;
}

type ReportControls = {
  analysis?: DiscoveryAnalysis;
  animateOverview: boolean;
  busy: boolean;
  refreshing: boolean;
  refreshError: string | null;
  onRefresh: () => void;
  compare: CompareSelection;
};

function ExplorerResults({
  result,
  benchmark,
  ...controls
}: {
  result: DiscoveryResult;
  benchmark?: SavedAnalysis["benchmark"];
} & ReportControls) {
  const summary = summarizeDiscovery(result);

  return (
    <div className="explorer-results">
      <DiscoveryReport
        key={controls.analysis?.analyzedAt ?? result.username}
        result={result}
        summary={summary}
        {...controls}
      />
      {benchmark && (
        <ExplorerBenchmark report={benchmark} followers={result.followers} />
      )}
      {summary.analysisCoverage ? (
        <AnalysisCoverage coverage={summary.analysisCoverage} />
      ) : null}
      <ExplorerPerformance result={result} />
      <ContentDetails result={result} />
    </div>
  );
}

function DiscoveryReport({
  result,
  summary,
  analysis,
  animateOverview,
  busy,
  refreshing,
  refreshError,
  onRefresh,
  compare,
}: {
  result: DiscoveryResult;
  summary: ReturnType<typeof summarizeDiscovery>;
} & ReportControls) {
  const metrics = createOverview(result, summary);
  const elapsed = useMetricReveal(metrics.length, animateOverview);
  const analyzedAt = analysis ? Date.parse(analysis.analyzedAt) : NaN;

  return (
    <section
      aria-labelledby="explorer-report-title"
      className="explorer-report"
    >
      <div className="explorer-section-heading">
        <h2 id="explorer-report-title">분석 결과</h2>
        <div className="explorer-report-actions">
          <AddToComparison
            username={result.username}
            selected={compare.handles.includes(result.username)}
            onToggle={compare.onToggle}
          />
          <ExplorerCompareLink selection={compare.handles} />
          <button
            type="button"
            className="explorer-refresh-button"
            disabled={busy}
            aria-busy={refreshing}
            onClick={onRefresh}
          >
            {refreshing ? (
              <LoaderCircle
                className="size-4 motion-safe:animate-spin"
                aria-hidden
              />
            ) : (
              <RefreshCw className="size-4" aria-hidden />
            )}
            {refreshing ? "분석 중" : "새로 분석"}
          </button>
        </div>
      </div>
      <div className="explorer-analysis-meta">
        <p className="explorer-analysis-time">
          {analysis && Number.isFinite(analyzedAt) ? (
            <>
              <time dateTime={analysis.analyzedAt}>
                {analysisDate.format(analyzedAt)} 분석
              </time>
              {analysis.cached ? (
                <span className="explorer-analysis-cached">저장된 결과</span>
              ) : null}
            </>
          ) : null}
        </p>
        <a href="#explorer-content-title" className="explorer-link">
          콘텐츠 보기 <ArrowDown className="size-4" aria-hidden />
        </a>
      </div>
      {refreshError ? (
        <p className="explorer-refresh-error" role="status">
          {refreshError} 이전 분석 결과를 표시하고 있어요.
        </p>
      ) : null}
      <div className="explorer-report-panel">
        <ProfilePortrait result={result} />
        <dl className="explorer-kpi-grid" data-animate={animateOverview}>
          {metrics.map((metric, index) => (
            <OverviewMetric
              key={metric.label}
              metric={metric}
              index={index}
              elapsed={elapsed}
            />
          ))}
        </dl>
      </div>
      <ReportScope result={result} summary={summary} />
    </section>
  );
}

function ReportScope({
  result,
  summary,
}: {
  result: DiscoveryResult;
  summary: ReturnType<typeof summarizeDiscovery>;
}) {
  const notes = [];
  if (summary.coverage === "portfolio")
    notes.push(`Lens 포트폴리오 ${integer.format(summary.collected)}개 기준`);
  if (summary.coverage === "partial") notes.push("일부 콘텐츠만 확인했어요");
  if (summary.coverage !== "portfolio" && summary.reelViews.collected > 0)
    notes.push(
      `릴스 ${integer.format(summary.reelViews.collected)}개 중 ${integer.format(summary.reelViews.measured)}개의 조회수 확인`,
    );
  if (result.source === "browser") notes.push("축약된 수치는 근삿값이에요");
  return notes.length ? (
    <p className="explorer-coverage">{notes.join(" · ")}</p>
  ) : null;
}

function AnalysisCoverage({
  coverage,
}: {
  coverage: NonNullable<
    ReturnType<typeof summarizeDiscovery>["analysisCoverage"]
  >;
}) {
  const {
    profileTotal,
    analyzed,
    collected,
    share,
    approximate,
    needsRefresh,
  } = coverage;
  const hasRatio = !needsRefresh && share !== null && profileTotal !== null;
  let value = `${integer.format(analyzed)}개`;
  let caption = "프로필 게시물 수를 확인할 수 없어 비율은 표시하지 않아요.";
  if (needsRefresh) {
    value = "—";
    caption = "새로 분석하면 프로필 게시물 기준 공개도를 확인할 수 있어요.";
  } else if (hasRatio) {
    const formattedShare =
      share < 1 && share >= 0.99995 ? ">99.99%" : formatReactionRate(share);
    const prefix = approximate ? "약 " : "";
    value = prefix + formattedShare;
    caption = `프로필 게시물 ${prefix}${integer.format(profileTotal)}개 중 ${integer.format(analyzed)}개 분석`;
  } else if (profileTotal === 0 && collected === 0) {
    caption = "프로필 게시물 0개";
  } else if (profileTotal !== null) {
    caption = "프로필 게시물 수와 수집 범위가 달라 비율을 표시하지 않아요.";
  }
  const collectionNote =
    needsRefresh && collected > 0
      ? `수집한 콘텐츠 ${integer.format(collected)}개 중 ${integer.format(analyzed)}개 분석`
      : !needsRefresh && collected !== analyzed
        ? `콘텐츠 ${integer.format(collected)}개 확인`
        : null;

  return (
    <section
      id="explorer-analysis-coverage"
      className="explorer-analysis-coverage"
      aria-labelledby="explorer-analysis-coverage-title"
    >
      <div className="explorer-analysis-coverage-intro">
        <h2 id="explorer-analysis-coverage-title">분석 공개도</h2>
        <p>좋아요, 댓글, 조회수 중 하나라도 확인된 콘텐츠를 집계해요.</p>
      </div>
      <div className="explorer-analysis-coverage-reading">
        <strong
          className="explorer-analysis-coverage-value"
          aria-hidden={needsRefresh || undefined}
        >
          {value}
        </strong>
        <p className="explorer-analysis-coverage-caption">{caption}</p>
        {hasRatio ? (
          <div className="explorer-analysis-coverage-track" aria-hidden="true">
            <span style={{ transform: `scaleX(${share})` }} />
          </div>
        ) : null}
        {collectionNote ? (
          <p className="explorer-analysis-coverage-collected">
            {collectionNote}
          </p>
        ) : null}
      </div>
    </section>
  );
}

function OverviewMetric({
  metric,
  index,
  elapsed,
}: {
  metric: ReportMetric;
  index: number;
  elapsed: number;
}) {
  const { label, value, description, format = integer.format } = metric;
  const delay = metricStaggerMs * index;
  const fraction = Math.max(0, Math.min(1, (elapsed - delay) / metricRevealMs));
  const eased = 1 - (1 - fraction) ** 3;
  const finalText = value === null ? "—" : format(value);
  const visibleText = value === null ? "—" : format(value * eased);

  return (
    <div
      className="explorer-metric explorer-kpi"
      data-emphasis={index === 0}
      style={
        {
          "--metric-delay": `${delay}ms`,
          "--reading-fit": `${156 / Math.max(finalText.length, 2)}cqw`,
        } as CSSProperties
      }
    >
      <dt title={description}>{label}</dt>
      <dd>
        <span className="explorer-number" aria-hidden>
          {visibleText}
        </span>
        <span className="sr-only">
          {value === null ? "확인할 수 없음" : finalText}
        </span>
      </dd>
    </div>
  );
}

function ProfilePortrait({ result }: { result: DiscoveryResult }) {
  const photo =
    result.avatarUrl ??
    result.items.find(({ imageUrl }) => imageUrl)?.imageUrl ??
    null;
  const initial =
    result.username.replace(/^_+/, "").slice(0, 1).toUpperCase() || "@";

  return (
    <div className="explorer-profile">
      <div className="explorer-portrait">
        {photo ? (
          <ExplorerImage
            key={photo}
            src={photo}
            className="explorer-profile-image"
          />
        ) : (
          <span className="explorer-profile-initial" aria-hidden>
            {initial}
          </span>
        )}
      </div>
      <div className="explorer-profile-caption">
        <p className="explorer-profile-name">
          {result.name ?? `@${result.username}`}
        </p>
        {result.name ? (
          <p className="explorer-handle">@{result.username}</p>
        ) : null}
        <div className="explorer-profile-links">
          <InstagramLink href={instagramProfileUrl(result.username)}>
            Instagram
          </InstagramLink>
          {result.lensUsername ? (
            <Link
              to="/$username"
              params={{ username: result.lensUsername }}
              className="explorer-link"
            >
              Lens 프로필 <ArrowUpRight className="size-4" aria-hidden />
            </Link>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function Metric({ metric }: { metric: ReportMetric }) {
  const { label, value, format = integer.format } = metric;
  return (
    <div className="explorer-metric">
      <dt>{label}</dt>
      <dd>
        {value === null ? (
          <>
            <span aria-hidden>—</span>
            <span className="sr-only">확인할 수 없음</span>
          </>
        ) : (
          format(value)
        )}
      </dd>
    </div>
  );
}

function ContentDetails({ result }: { result: DiscoveryResult }) {
  const hasReels = result.items.some((item) => item.kind === "reel");
  const hasPosts = result.items.some((item) => item.kind === "post");
  const [tab, setTab] = useState<"post" | "reel">(
    hasReels && !hasPosts ? "reel" : "post",
  );
  const [sort, setSort] = useState<"default" | "likes" | "views">("default");
  const items = result.items.filter((item) => item.kind === tab);
  if (sort !== "default")
    items.sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1));

  return (
    <section
      aria-labelledby="explorer-content-title"
      className="explorer-details"
    >
      <div className="explorer-section-heading">
        <h2 id="explorer-content-title">콘텐츠별 지표</h2>
        <p>{result.items.length}개 수집</p>
      </div>
      <div className="explorer-detail-controls">
        <div
          role="group"
          aria-label="콘텐츠 유형"
          className="explorer-content-filters"
        >
          {(
            [
              ["post", "게시물"],
              ["reel", "릴스"],
            ] as const
          ).map(([key, label]) => (
            <button
              type="button"
              key={key}
              aria-pressed={tab === key}
              onClick={() => {
                setTab(key);
                setSort("default");
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {items.length > 1 ? (
          <select
            aria-label="콘텐츠 정렬"
            value={sort}
            onChange={(event) => setSort(event.target.value as typeof sort)}
          >
            <option value="default">기본 순서</option>
            <option value="likes">좋아요 많은 순</option>
            {tab === "reel" ? (
              <option value="views">조회수 많은 순</option>
            ) : null}
          </select>
        ) : null}
      </div>
      {items.length ? (
        <ul className="explorer-content-list" key={tab}>
          {items.map((item, index) => (
            <ContentCard key={item.id} item={item} index={index} />
          ))}
        </ul>
      ) : (
        <p className="explorer-content-empty">
          {tab === "reel" && result.reelsUnavailable
            ? "Instagram 릴스 탭을 읽지 못했어요."
            : "이 탭에서 확인된 콘텐츠가 없어요."}
        </p>
      )}
      <p className="explorer-coverage">—는 확인할 수 없는 수치입니다.</p>
    </section>
  );
}

function ExplorerImage({
  src,
  className,
  lazy = false,
}: {
  src: string;
  className: string;
  lazy?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  if (failed)
    return (
      <span className={cn(className, "explorer-missing-image")} aria-hidden>
        <Camera className="size-7" />
      </span>
    );
  return (
    <img
      src={src}
      alt=""
      className={className}
      loading={lazy ? "lazy" : undefined}
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function ContentCard({ item, index }: { item: DiscoveryItem; index: number }) {
  const label =
    item.title || `${item.kind === "reel" ? "릴스" : "게시물"} ${index + 1}`;
  return (
    <li className="explorer-content-card">
      <a href={item.url} target="_blank" rel="noopener noreferrer">
        <span className="explorer-content-image">
          {item.imageUrl ? (
            <ExplorerImage
              src={item.imageUrl}
              className="explorer-content-photo"
              lazy
            />
          ) : (
            <Camera className="size-6" aria-hidden />
          )}
        </span>
        <div className="explorer-content-summary">
          <div>
            <h3>{label}</h3>
            <ArrowUpRight className="size-4 shrink-0" aria-hidden />
          </div>
          <dl>
            <Metric metric={{ label: "좋아요", value: item.likes }} />
            <Metric metric={{ label: "댓글", value: item.comments }} />
            {item.kind === "reel" || item.views !== null ? (
              <Metric metric={{ label: "조회수", value: item.views }} />
            ) : null}
          </dl>
        </div>
      </a>
    </li>
  );
}
