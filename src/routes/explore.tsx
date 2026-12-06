import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent,
  type TouchEvent,
} from "react";
import { Link, createFileRoute } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Camera,
  Search,
} from "lucide-react";
import { LogoMark, Wordmark } from "@/components/logo";
import { LENS_PUBLIC_ORIGIN } from "@/lib/hypeup/public-origin";
import { summarizeDiscovery } from "@/lib/instagram/discovery-metrics";
import { streamDiscoverySearch } from "@/lib/instagram/discovery-stream-client";
import {
  DISCOVERY_QUERY_LENGTH,
  instagramProfileUrl,
  normalizeInstagramHandle,
  type DiscoveryItem,
  type DiscoveryProgress,
  type DiscoveryResponse,
  type DiscoveryResult,
} from "@/lib/instagram/discovery";
import { cn } from "@/lib/utils";
import "./explorer.css";

export const Route = createFileRoute("/explore")({
  head: () => ({
    meta: [
      { title: "Creator Explorer · Lens" },
      {
        name: "description",
        content:
          "인스타그램 아이디로 크리에이터의 공개 프로필과 콘텐츠 지표를 확인하세요.",
      },
    ],
    links: [{ rel: "canonical", href: `${LENS_PUBLIC_ORIGIN}/explore` }],
  }),
  component: Explore,
});

const integer = new Intl.NumberFormat("ko-KR");
const decimal = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 2,
});
const sourceLabels = {
  api: "Instagram API",
  browser: "Instagram 공개 화면",
  lens: "Lens 공개 프로필",
};
const digits = "0123456789".split("");

const searchStages = [
  {
    stage: "connecting",
    label: "연결",
    title: "공개 조회에 연결하고 있어요",
  },
  { stage: "profile", label: "프로필", title: "프로필을 확인하고 있어요" },
  { stage: "collecting", label: "수집", title: "공개 지표를 모으고 있어요" },
  { stage: "summarizing", label: "리포트", title: "리포트를 정리하고 있어요" },
] as const satisfies ReadonlyArray<{
  stage: DiscoveryProgress["stage"];
  label: string;
  title: string;
}>;

type ActiveSearch = { username: string; progress: DiscoveryProgress };

function Explore() {
  const [input, setInput] = useState("");
  const [response, setResponse] = useState<DiscoveryResponse | null>(null);
  const [activeSearch, setActiveSearch] = useState<ActiveSearch | null>(null);
  const request = useRef<AbortController | null>(null);
  const busy = activeSearch !== null;
  const hasResult = response?.ok === true;
  const stageIndex = activeSearch
    ? searchStages.findIndex(
        ({ stage }) => stage === activeSearch.progress.stage,
      )
    : 0;
  const stageTitle = searchStages[stageIndex].title;

  useEffect(
    () => () => {
      request.current?.abort();
      request.current = null;
    },
    [],
  );

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const username = normalizeInstagramHandle(input);
    if (!username) {
      setResponse({
        ok: false,
        error: "인스타그램 아이디나 프로필 링크를 확인해 주세요.",
      });
      return;
    }

    const controller = new AbortController();
    request.current = controller;
    event.currentTarget.querySelector("input")?.blur();
    setResponse(null);
    setActiveSearch({ username, progress: { stage: "connecting" } });
    try {
      const result = await streamDiscoverySearch(
        username,
        (progress) => {
          if (request.current !== controller) return;
          setActiveSearch((current) => ({
            username,
            progress: {
              ...current?.progress,
              ...progress,
              retrying: progress.retrying,
            },
          }));
        },
        controller.signal,
      );
      if (request.current === controller) setResponse(result);
    } catch {
      if (request.current === controller) {
        setResponse({
          ok: false,
          username,
          error: "조회가 지연되고 있어요. 잠시 후 다시 시도해 주세요.",
        });
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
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
        <Link to="/" className="explorer-link">
          Lens 홈 <ArrowUpRight className="size-4" aria-hidden />
        </Link>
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
              Creator <em>Explorer</em>
            </h1>
            {!hasResult ? (
              <p>
                인스타그램 아이디나 프로필 링크를 입력해 공개 성과를 살펴보세요.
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
                required
              />
            </label>
            <button
              type="submit"
              disabled={busy}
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
          />
        ) : null}
      </main>
      <p className="sr-only" role="status" aria-atomic="true">
        {activeSearch
          ? activeSearch.progress.retrying
            ? `${stageTitle}. 연결이 잠시 지연돼 다시 시도하고 있어요.`
            : stageTitle
          : hasResult
            ? "리포트가 준비됐어요."
            : ""}
      </p>
      {activeSearch ? (
        <ExplorerSearchProgress
          search={activeSearch}
          stageIndex={stageIndex}
          title={stageTitle}
        />
      ) : null}
    </div>
  );
}

function ExplorerSearchProgress({
  search,
  stageIndex,
  title,
}: {
  search: ActiveSearch;
  stageIndex: number;
  title: string;
}) {
  const { found, measured, total, retrying } = search.progress;
  const counts = [
    { label: "콘텐츠 발견", value: found },
    { label: "지표 확인", value: measured },
    { label: "프로필 게시물", value: total },
  ].filter(
    (entry): entry is { label: string; value: number } => entry.value != null,
  );

  return (
    <div className="explorer-progress-overlay">
      <section
        className="explorer-progress"
        aria-label="공개 지표 조회 진행 상황"
      >
        <div
          className="explorer-progress-ring"
          role="progressbar"
          aria-label="공개 지표 조회 단계"
          aria-valuetext={`총 ${searchStages.length}단계 중 ${stageIndex + 1}단계`}
        >
          <svg viewBox="0 0 116 116" fill="none" aria-hidden="true">
            {searchStages.map(({ stage }, index) => (
              <circle
                key={stage}
                className="explorer-progress-segment"
                data-state={
                  index < stageIndex
                    ? "complete"
                    : index === stageIndex
                      ? "active"
                      : undefined
                }
                cx="58"
                cy="58"
                r="50"
                pathLength="100"
                strokeDasharray="21 79"
                strokeDashoffset={-25 * index}
                transform="rotate(-83 58 58)"
              />
            ))}
          </svg>
          <span className="explorer-progress-step" aria-hidden="true">
            <strong>{stageIndex + 1}</strong>
            <span> / {searchStages.length}</span>
          </span>
        </div>
        <div className="explorer-progress-copy">
          <p className="explorer-progress-handle">@{search.username}</p>
          <h2>{title}</h2>
          {retrying ? (
            <p className="explorer-progress-retry">
              연결이 잠시 지연돼 다시 시도하고 있어요.
            </p>
          ) : null}
        </div>
        {counts.length ? (
          <dl className="explorer-progress-counts">
            {counts.map(({ label, value }) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{integer.format(value)}개</dd>
              </div>
            ))}
          </dl>
        ) : null}
        <ol className="explorer-progress-stages" aria-label="조회 단계">
          {searchStages.map(({ stage, label }, index) => (
            <li
              key={stage}
              aria-current={index === stageIndex ? "step" : undefined}
            >
              {label}
            </li>
          ))}
        </ol>
      </section>
    </div>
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
  note?: string;
  format?: (value: number) => string;
};

type ReportSlide = {
  label: string;
  title: string;
  description?: string;
  primary: ReportMetric;
  secondary: [ReportMetric, ReportMetric];
};

function createSlides(
  result: DiscoveryResult,
  summary: ReturnType<typeof summarizeDiscovery>,
): ReportSlide[] {
  const { likes, comments, views, collected, reactionSample } = summary;
  return [
    {
      label: "계정",
      title: "계정 규모",
      primary: { label: "팔로워", value: result.followers },
      secondary: [
        { label: "팔로잉", value: result.following },
        { label: "계정 게시물", value: result.mediaCount },
      ],
    },
    {
      label: "반응",
      title: "콘텐츠가 얻은 반응",
      description: "좋아요와 댓글이 모두 확인된 콘텐츠로 합산했어요.",
      primary: {
        label: "좋아요 + 댓글",
        value: summary.totalReactions,
        note: `${reactionSample}개 확인 · ${collected}개 수집`,
      },
      secondary: [
        {
          label: "좋아요 합계",
          value: likes.total,
          note: `${likes.measured}개 확인`,
        },
        {
          label: "댓글 합계",
          value: comments.total,
          note: `${comments.measured}개 확인`,
        },
      ],
    },
    {
      label: "평균",
      title: "콘텐츠당 반응",
      description:
        "좋아요와 댓글이 모두 확인된 콘텐츠의 평균 반응을 팔로워 수로 나눴어요. 같은 사람이 남긴 여러 반응도 포함해요.",
      primary: {
        label: "팔로워 대비 게시물 반응률 (ROP)",
        value: summary.reactionsPerFollower,
        format: formatReactionRate,
        note: `${reactionSample}개 확인 · ${collected}개 수집`,
      },
      secondary: [
        {
          label: "평균 좋아요",
          value: summary.likesPerPost,
          format: decimal.format,
          note: `${likes.measured}개 확인`,
        },
        {
          label: "평균 댓글",
          value: summary.commentsPerPost,
          format: decimal.format,
          note: `${comments.measured}개 확인`,
        },
      ],
    },
    {
      label: "조회",
      title: "콘텐츠가 기록한 조회수",
      description: "조회수가 공개된 콘텐츠에 한해 합산했어요.",
      primary: { label: "조회수 합계", value: views.total },
      secondary: [
        { label: "조회수 확인 콘텐츠", value: views.measured },
        { label: "수집 콘텐츠", value: collected },
      ],
    },
  ];
}

function formatReactionRate(value: number) {
  return value > 0 && value < 0.0001 ? "<0.01%" : percent.format(value);
}

function ExplorerResults({ result }: { result: DiscoveryResult }) {
  const summary = summarizeDiscovery(result);
  return (
    <div className="explorer-results">
      <DiscoveryReport result={result} summary={summary} />
      <ContentDetails result={result} />
    </div>
  );
}

function DiscoveryReport({
  result,
  summary,
}: {
  result: DiscoveryResult;
  summary: ReturnType<typeof summarizeDiscovery>;
}) {
  const [active, setActive] = useState(0);
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const slides = createSlides(result, summary);
  const slide = slides[active];
  const last = slides.length - 1;

  function navigate(key: number) {
    setActive(Math.max(0, Math.min(key, last)));
  }

  function handleReportKey(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
      return;
    const target = event.target as HTMLElement;
    if (target.closest("a, input, select, textarea, [contenteditable]")) return;
    switch (event.key) {
      case "ArrowLeft":
        navigate(active - 1);
        break;
      case "ArrowRight":
        navigate(active + 1);
        break;
      case "Home":
        navigate(0);
        break;
      case "End":
        navigate(last);
        break;
      default:
        return;
    }
    event.preventDefault();
  }

  function startSwipe(event: TouchEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement;
    const touch = event.touches[0];
    swipe.current =
      event.touches.length === 1 && !target.closest("a, button, input, select")
        ? { id: touch.identifier, x: touch.clientX, y: touch.clientY }
        : null;
  }

  function finishSwipe(event: TouchEvent<HTMLDivElement>) {
    const start = swipe.current;
    swipe.current = null;
    if (!start || event.touches.length) return;
    const touch = Array.from(event.changedTouches).find(
      ({ identifier }) => identifier === start.id,
    );
    if (!touch) return;
    const dx = touch.clientX - start.x;
    const dy = touch.clientY - start.y;
    if (Math.abs(dx) >= 48 && Math.abs(dx) >= Math.abs(dy) * 1.35) {
      navigate(active + (dx < 0 ? 1 : -1));
    }
  }

  return (
    <section
      aria-labelledby="explorer-report-title"
      className="explorer-report"
      onKeyDown={handleReportKey}
      tabIndex={0}
    >
      <div className="explorer-section-heading">
        <h2 id="explorer-report-title">계정 성과 리포트</h2>
        <a href="#explorer-content-title" className="explorer-link">
          콘텐츠 보기 <ArrowDown className="size-4" aria-hidden />
        </a>
      </div>
      <div
        className="explorer-stage"
        onTouchStart={startSwipe}
        onTouchEnd={finishSwipe}
        onTouchCancel={() => {
          swipe.current = null;
        }}
      >
        <ProfilePortrait result={result} />
        <div
          className="explorer-slide"
          data-tone={active % 2 === 0 ? "light" : "dark"}
        >
          <div
            key={active}
            id="explorer-report-slide"
            className="explorer-slide-content"
          >
            <div>
              <h3>{slide.title}</h3>
              {slide.description ? <p>{slide.description}</p> : null}
            </div>
            <div className="explorer-report-stats">
              <dl>
                <Metric metric={slide.primary} prominent />
              </dl>
              <dl className="explorer-secondary-stats">
                {slide.secondary.map((metric) => (
                  <Metric metric={metric} key={metric.label} />
                ))}
              </dl>
            </div>
          </div>
        </div>
      </div>
      <div className="explorer-chapter-bar">
        <div
          role="group"
          aria-label="리포트 장 선택"
          className="explorer-chapters"
        >
          {slides.map(({ label }, index) => (
            <button
              key={label}
              type="button"
              aria-current={index === active ? "step" : undefined}
              aria-controls="explorer-report-slide"
              onClick={() => navigate(index)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="explorer-chapter-arrows">
          <button
            type="button"
            aria-label="이전 장"
            aria-disabled={active === 0}
            aria-controls="explorer-report-slide"
            onClick={() => navigate(active - 1)}
          >
            <ArrowLeft className="size-4" aria-hidden />
          </button>
          <span aria-hidden>
            {active + 1} / {slides.length}
          </span>
          <button
            type="button"
            aria-label="다음 장"
            aria-disabled={active === last}
            aria-controls="explorer-report-slide"
            onClick={() => navigate(active + 1)}
          >
            <ArrowRight className="size-4" aria-hidden />
          </button>
        </div>
      </div>
      <span className="sr-only" role="status" aria-atomic="true">
        {active + 1} / {slides.length}장, {slide.title}
      </span>
      <p className="explorer-coverage">
        <strong>{sourceLabels[result.source]}</strong>
        {summary.coverage === "portfolio"
          ? "에 공개된 포트폴리오만 집계했어요."
          : summary.coverage === "partial"
            ? `에서 확인한 콘텐츠 ${summary.collected}개를 집계했어요. 전체 계정 통계와 다를 수 있어요.`
            : `에서 공개 콘텐츠 ${summary.collected}개를 모두 수집했어요.`}
        {" 지표마다 확인 가능한 수치만 집계했어요."}
        {result.source === "browser"
          ? " 화면에서 축약된 수치는 근삿값이에요."
          : null}
      </p>
    </section>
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

function Metric({
  metric,
  prominent = false,
}: {
  metric: ReportMetric;
  prominent?: boolean;
}) {
  const { label, value, note, format = integer.format } = metric;
  const text = value === null ? "—" : format(value);
  return (
    <div
      className={cn(
        "explorer-metric",
        prominent && "explorer-metric-prominent",
      )}
    >
      <dt>{label}</dt>
      <dd>
        {prominent ? (
          <RollingNumber text={text} />
        ) : (
          <>
            <span aria-hidden>{text}</span>
            <span className="sr-only">
              {value === null ? "확인할 수 없음" : text}
            </span>
          </>
        )}
      </dd>
      {note ? <dd className="explorer-metric-note">{note}</dd> : null}
    </div>
  );
}

function RollingNumber({ text }: { text: string }) {
  const measure = {
    "--reading-fit": `${160 / Math.max(text.length, 2)}cqw`,
  } as CSSProperties;
  return (
    <>
      <span className="sr-only">{text === "—" ? "확인할 수 없음" : text}</span>
      <span className="explorer-number" aria-hidden style={measure}>
        {Array.from(text, (character, position) => (
          <span key={position} className="explorer-digit">
            {/^[0-9]$/.test(character) ? (
              <span
                className="explorer-digit-reel"
                style={
                  {
                    "--digit": Number(character),
                    "--digit-delay": `${Math.min(position, 8) * 35}ms`,
                  } as CSSProperties
                }
              >
                {digits.map((digit) => (
                  <span key={digit}>{digit}</span>
                ))}
              </span>
            ) : (
              character
            )}
          </span>
        ))}
      </span>
    </>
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
        <h2 id="explorer-content-title">콘텐츠 성과</h2>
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
