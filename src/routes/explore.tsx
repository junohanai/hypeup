import { useState, type FormEvent } from "react";
import { Link, createFileRoute } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowUpRight,
  Camera,
  Heart,
  Instagram,
  LoaderCircle,
  Search,
} from "lucide-react";
import { LogoMark, Wordmark } from "@/components/logo";
import { useTaskProgress } from "@/components/route-progress";
import { LENS_PUBLIC_ORIGIN } from "@/lib/hypeup/public-origin";
import { searchInstagram } from "@/lib/instagram/discovery-api";
import {
  instagramProfileUrl,
  normalizeInstagramHandle,
  type DiscoveryItem,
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

const number = new Intl.NumberFormat("ko-KR");
const sourceLabels = {
  api: "Instagram API",
  browser: "Instagram 공개 화면",
  lens: "Lens 공개 프로필",
};

function Explore() {
  const startProgress = useTaskProgress();
  const [input, setInput] = useState("");
  const [response, setResponse] = useState<DiscoveryResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const hasResult = response?.ok === true;

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const username = normalizeInstagramHandle(input);
    if (!username) {
      setResponse({ ok: false, error: "Instagram 아이디를 확인해 주세요." });
      return;
    }
    setBusy(true);
    setResponse(null);
    const progress = startProgress({
      label: "공개 지표 불러오는 중",
      detail: `@${username}`,
    });
    try {
      const result = await searchInstagram({ data: { username } });
      setResponse(result);
      if (result.ok)
        progress.update({ label: "공개 지표를 가져왔어요", value: 100 });
    } catch {
      setResponse({
        ok: false,
        username,
        error: "조회가 지연되고 있어요. 잠시 후 다시 시도해 주세요.",
      });
    } finally {
      progress.finish();
      setBusy(false);
    }
  }

  return (
    <div className="creator-explorer min-h-dvh bg-[#f5f4ed] text-[#171812]">
      <header className="mx-auto flex max-w-[1280px] items-center justify-between gap-3 px-5 py-4 sm:px-8 sm:py-6 lg:px-12">
        <Link
          to="/"
          aria-label="Lens 홈"
          className="inline-flex min-h-11 items-center gap-2.5 rounded-full focus-visible:outline-2 focus-visible:outline-offset-4"
        >
          <LogoMark className="size-9" /> <Wordmark />
        </Link>
        <Link
          to="/"
          className="inline-flex min-h-11 items-center gap-1.5 text-sm font-semibold hover:underline"
        >
          Lens 홈 <ArrowUpRight className="size-4" aria-hidden />
        </Link>
      </header>

      <main className="mx-auto w-full max-w-[1280px] px-5 pt-5 pb-20 sm:px-8 sm:pt-8 lg:px-12">
        <section
          className={cn(
            "explorer-banner relative isolate overflow-hidden rounded-[28px] bg-[#25251e] px-5 text-[#f9f8ec] sm:px-9 lg:px-14",
            hasResult ? "py-5 sm:py-7" : "py-9 sm:py-12 lg:py-16",
          )}
          aria-labelledby="explore-title"
        >
          <div className="relative max-w-[710px]">
            {!hasResult ? (
              <Instagram
                className="mb-5 size-6 text-[#e8fc83] sm:mb-7"
                aria-hidden
              />
            ) : null}
            <h1
              id="explore-title"
              className={cn(
                "explorer-title font-semibold leading-[0.92] tracking-[-0.075em]",
                hasResult
                  ? "text-[clamp(2.25rem,6.2vw,4.7rem)]"
                  : "text-[clamp(3rem,8.8vw,7.3rem)]",
              )}
            >
              Creator{hasResult ? " " : <br />}
              <em className="font-normal text-[#e8fc83]">Explorer</em>
            </h1>
            {!hasResult ? (
              <p className="mt-5 max-w-md text-sm leading-relaxed text-[#e2dfd0] [word-break:keep-all] sm:mt-7 sm:text-base">
                인스타그램 아이디로 크리에이터의 공개 지표를 확인하세요.
              </p>
            ) : null}
            <form
              role="search"
              onSubmit={search}
              className="mt-5 flex max-w-[570px] min-w-0 items-stretch gap-1 rounded-2xl bg-[#faf9ef] p-1.5 text-[#171812] sm:mt-7 sm:gap-2"
            >
              <label className="flex min-w-0 flex-1 items-center gap-2.5 px-2 sm:px-3">
                <Search
                  className="size-[18px] shrink-0 text-[#606153]"
                  aria-hidden
                />
                <span className="sr-only">Instagram 아이디</span>
                <input
                  type="search"
                  className="min-h-11 w-full min-w-0 bg-transparent text-base outline-0 placeholder:text-[#65665a] focus-visible:placeholder:opacity-80"
                  placeholder="@Instagram 아이디"
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  maxLength={32}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                />
              </label>
              <button
                type="submit"
                disabled={busy}
                className="inline-flex min-h-11 min-w-[80px] items-center justify-center gap-2 rounded-[11px] bg-[#e0f566] px-3.5 text-sm font-bold transition-colors hover:bg-[#d7ec56] focus-visible:outline-2 focus-visible:outline-offset-2 disabled:opacity-65 sm:px-5"
              >
                {busy ? (
                  <LoaderCircle
                    className="size-4 motion-safe:animate-spin"
                    aria-label="조회 중"
                  />
                ) : (
                  <>
                    검색 <ArrowRight className="size-4" aria-hidden />
                  </>
                )}
              </button>
            </form>
          </div>
        </section>

        {response?.ok === false ? (
          <div
            className="explorer-rise mt-6 flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[#dbdacd] bg-white/45 px-5 py-4"
            role="status"
          >
            <p className="text-sm text-[#515345]">{response.error}</p>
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
    </div>
  );
}

function InstagramLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-10 w-fit items-center gap-1.5 text-sm font-bold hover:underline"
    >
      {children} <ArrowUpRight className="size-4 shrink-0" aria-hidden />
    </a>
  );
}

function Metric({
  label,
  value,
  prominent = false,
}: {
  label: string;
  value: number | null;
  prominent?: boolean;
}) {
  const text = value === null ? "—" : number.format(value);
  return (
    <div className="min-w-0">
      <dt className="mb-1 text-[11px] leading-snug font-semibold text-[#626456] sm:text-xs">
        {label}
      </dt>
      <dd
        className={cn(
          "font-semibold leading-none tracking-[-0.055em] break-all tabular-nums",
          prominent
            ? "text-[clamp(1.4rem,4.4vw,3.7rem)]"
            : "text-[clamp(1rem,3.2vw,1.7rem)]",
        )}
      >
        {text}
      </dd>
    </div>
  );
}

function ExplorerResults({ result }: { result: DiscoveryResult }) {
  const hasReels = result.items.some((item) => item.kind === "reel");
  const hasPosts = result.items.some((item) => item.kind === "post");
  const [tab, setTab] = useState<"post" | "reel">(
    hasReels && !hasPosts ? "reel" : "post",
  );
  const [sort, setSort] = useState<"default" | "likes" | "views">("default");
  const filtered = result.items.filter((item) => item.kind === tab);
  const items =
    sort === "default"
      ? filtered
      : [...filtered].sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1));
  const visibleLikes = result.items.flatMap(({ likes }) =>
    likes === null ? [] : [likes],
  );
  const likes = visibleLikes.length
    ? visibleLikes.reduce((sum, count) => sum + count, 0)
    : null;
  const photo =
    result.avatarUrl ??
    result.items.find(({ imageUrl }) => imageUrl)?.imageUrl ??
    null;

  return (
    <div className="mt-6 space-y-9 sm:mt-9 sm:space-y-13">
      <section
        className="explorer-rise grid grid-cols-[minmax(0,.76fr)_minmax(0,1.24fr)] overflow-hidden rounded-[25px] border border-[#dfded2] bg-[#fcfbf4] sm:grid-cols-[minmax(200px,.78fr)_minmax(0,1.22fr)] lg:grid-cols-[minmax(0,.7fr)_minmax(0,1.3fr)]"
        aria-label="계정 요약"
      >
        <div className="explorer-portrait relative min-h-[230px] overflow-hidden sm:min-h-[330px]">
          {photo ? (
            <ExplorerImage
              key={photo}
              src={photo}
              className="absolute inset-0 size-full object-cover"
            />
          ) : (
            <span
              aria-hidden
              className="absolute inset-0 grid place-items-center text-[clamp(4rem,17vw,12rem)] leading-none font-semibold text-[#22261b]/75"
            >
              {result.username.replace(/^_+/, "").slice(0, 1).toUpperCase() ||
                "@"}
            </span>
          )}
        </div>
        <div className="flex min-w-0 flex-col justify-center p-3.5 min-[400px]:p-5 sm:p-8 lg:p-12">
          <p className="text-[10px] font-semibold text-[#646755] sm:text-xs">
            {sourceLabels[result.source]}
          </p>
          <h2 className="mt-1 text-[clamp(1.2rem,5vw,3.4rem)] leading-[1.06] font-semibold tracking-[-0.053em] [overflow-wrap:anywhere]">
            {result.name ?? `@${result.username}`}
          </h2>
          {result.name ? (
            <p className="mt-1 truncate text-[11px] text-[#5f6253] sm:text-sm">
              @{result.username}
            </p>
          ) : null}
          <dl className="explorer-stats mt-4 grid grid-cols-2 gap-x-2 gap-y-4 border-y border-[#e0dfd2] py-3.5 sm:mt-6 sm:gap-5 sm:py-5">
            <Metric label="팔로워" value={result.followers} prominent />
            <Metric label="표시된 콘텐츠 좋아요" value={likes} prominent />
            <Metric label="팔로잉" value={result.following} prominent />
            <Metric label="게시물" value={result.mediaCount} prominent />
          </dl>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 text-sm sm:mt-3">
            <InstagramLink href={instagramProfileUrl(result.username)}>
              Instagram
            </InstagramLink>
            {result.lensUsername ? (
              <Link
                to="/$username"
                params={{ username: result.lensUsername }}
                className="inline-flex min-h-10 items-center gap-1.5 font-bold hover:underline"
              >
                Lens 프로필 <ArrowUpRight className="size-4" aria-hidden />
              </Link>
            ) : null}
          </div>
        </div>
      </section>

      <section
        className="explorer-rise explorer-results"
        aria-labelledby="explorer-content-title"
      >
        <h2
          id="explorer-content-title"
          className="text-2xl font-semibold tracking-[-0.045em] sm:text-4xl"
        >
          콘텐츠 성과
        </h2>
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 sm:mt-5">
          <div
            role="group"
            aria-label="콘텐츠 유형"
            className="flex gap-1 rounded-full border border-[#d9dbca] bg-white/40 p-1"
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
                className={cn(
                  "min-h-10 rounded-full px-4 text-sm font-bold transition-colors",
                  tab === key
                    ? "bg-[#28291e] text-[#f9f8ec]"
                    : "text-[#4c5040] hover:bg-[#e7e9d9]",
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {items.length > 1 ? (
            <select
              aria-label="콘텐츠 정렬"
              className="min-h-11 rounded-full border border-[#d9dbca] bg-transparent px-3 text-sm font-semibold"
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
          <ul className="mt-4 grid gap-3 lg:grid-cols-2" key={tab}>
            {items.map((item, index) => (
              <ContentCard key={item.id} item={item} index={index} />
            ))}
          </ul>
        ) : (
          <p className="mt-4 rounded-2xl border border-[#dfded2] bg-white/35 p-5 text-sm text-[#515345]">
            {tab === "reel" && result.reelsUnavailable
              ? "Instagram 릴스 탭을 읽지 못했어요."
              : "이 탭에서 확인된 콘텐츠가 없어요."}
          </p>
        )}
        <p className="mt-4 text-xs leading-relaxed text-[#606153]">
          —는 확인할 수 없는 수치입니다.
          {result.source === "lens"
            ? " Lens에서 공개한 포트폴리오만 표시합니다."
            : null}
          {result.source === "browser"
            ? " Instagram 화면에서 축약된 수치는 근삿값입니다."
            : null}
        </p>
      </section>
    </div>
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
      <span
        className={cn(className, "grid place-items-center text-[#414634]")}
        aria-hidden
      >
        <Camera className="size-8" />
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
    <li
      className="explorer-rise overflow-hidden rounded-[20px] border border-[#dedfd1] bg-[#fcfbf4]"
      style={{ animationDelay: `${Math.min(index, 5) * 45}ms` }}
    >
      <a
        href={item.url}
        target="_blank"
        rel="noopener noreferrer"
        className="group grid h-full grid-cols-[minmax(66px,.42fr)_minmax(0,1fr)] focus-visible:outline-2 focus-visible:outline-offset-[-3px]"
      >
        <span className="explorer-portrait relative block min-h-[120px] overflow-hidden">
          {item.imageUrl ? (
            <ExplorerImage
              src={item.imageUrl}
              className="absolute inset-0 size-full object-cover motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-hover:scale-105"
              lazy
            />
          ) : (
            <Heart
              className="absolute inset-0 m-auto size-6 text-[#424735]"
              aria-hidden
            />
          )}
        </span>
        <div className="flex min-w-0 flex-col justify-center px-3 py-4 sm:px-5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="truncate text-sm font-bold group-hover:underline">
              {label}
            </h3>
            <ArrowUpRight
              className="size-4 shrink-0 text-[#606153]"
              aria-hidden
            />
          </div>
          <dl className="mt-3 grid grid-cols-3 gap-2 sm:mt-4">
            <Metric label="좋아요" value={item.likes} />
            <Metric label="댓글" value={item.comments} />
            {item.kind === "reel" ? (
              <Metric label="조회수" value={item.views} />
            ) : null}
          </dl>
        </div>
      </a>
    </li>
  );
}
