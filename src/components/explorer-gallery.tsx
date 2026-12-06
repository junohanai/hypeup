import { useEffect, useRef, useState, type MouseEvent } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowDown,
  ArrowRight,
  Check,
  GitCompareArrows,
  LoaderCircle,
  Plus,
  RefreshCw,
} from "lucide-react";
import { formatCount } from "@/lib/hypeup/format";
import type { DiscoveryRecentCreator } from "@/lib/instagram/discovery-gallery";
import { DISCOVERY_COMPARISON_LIMIT } from "@/lib/instagram/discovery";

export function ExplorerGallery({
  creators,
  hasMore,
  loading,
  error,
  canAutoLoad,
  loadMore,
  selection,
  onToggleCompare,
}: {
  creators: readonly DiscoveryRecentCreator[];
  hasMore: boolean;
  loading: boolean;
  error: boolean;
  canAutoLoad: boolean;
  loadMore: (automatic: boolean) => void;
  selection: string[];
  onToggleCompare: (username: string) => void;
}) {
  const grid = useRef<HTMLUListElement | null>(null);
  const sentinel = useRef<HTMLDivElement | null>(null);
  const keyboardRequest = useRef<{
    count: number;
    button: HTMLButtonElement;
  } | null>(null);

  useEffect(() => {
    const target = sentinel.current;
    if (
      !target ||
      !hasMore ||
      !canAutoLoad ||
      typeof IntersectionObserver === "undefined"
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        loadMore(true);
      },
      { rootMargin: "0px 0px 220px 0px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, [canAutoLoad, hasMore, loadMore]);

  useEffect(() => {
    const intent = keyboardRequest.current;
    if (!intent || loading) return;
    keyboardRequest.current = null;
    const focusStayedHere =
      document.activeElement === intent.button ||
      (!intent.button.isConnected && document.activeElement === document.body);
    if (focusStayedHere && creators.length > intent.count) {
      grid.current?.children[intent.count]
        ?.querySelector<HTMLAnchorElement>(".explorer-gallery-card")
        ?.focus();
    }
  }, [creators.length, loading]);

  function requestFromButton(event: MouseEvent<HTMLButtonElement>) {
    if (loading) return;
    if (event.detail === 0) {
      keyboardRequest.current = {
        count: creators.length,
        button: event.currentTarget,
      };
    }
    loadMore(false);
  }

  return (
    <section
      className="explorer-gallery"
      aria-labelledby="explorer-gallery-heading"
    >
      <div className="explorer-gallery-heading">
        <h2 id="explorer-gallery-heading">최근 조회된 인플루언서</h2>
        <ExplorerCompareLink selection={selection} />
      </div>
      {creators.length ? (
        <p className="explorer-gallery-compare-hint">
          카드의 + 버튼으로 최대 {DISCOVERY_COMPARISON_LIMIT}명까지 비교할 수
          있어요.
        </p>
      ) : null}
      {creators.length ? (
        <ul className="explorer-gallery-grid" ref={grid}>
          {creators.map((creator) => (
            <li className="explorer-gallery-entry" key={creator.username}>
              <CreatorCard creator={creator} />
              <AddToComparison
                username={creator.username}
                selected={selection.includes(creator.username)}
                onToggle={onToggleCompare}
                iconOnly
              />
            </li>
          ))}
        </ul>
      ) : !hasMore ? (
        <p className="explorer-gallery-empty">
          조회된 인플루언서를 이곳에서 다시 열 수 있어요.
        </p>
      ) : null}
      {hasMore ? (
        <div className="explorer-gallery-pagination" ref={sentinel}>
          {error ? (
            <p className="explorer-gallery-pagination-error" role="status">
              추가 결과를 불러오지 못했어요.
            </p>
          ) : null}
          <button
            type="button"
            className="explorer-gallery-more"
            aria-disabled={loading || undefined}
            aria-busy={loading || undefined}
            onClick={requestFromButton}
          >
            {loading ? (
              <LoaderCircle
                className="size-4 motion-safe:animate-spin"
                aria-hidden
              />
            ) : error ? (
              <RefreshCw className="size-4" aria-hidden />
            ) : (
              <ArrowDown className="size-4" aria-hidden />
            )}
            {loading ? "불러오는 중" : error ? "다시 시도" : "더 보기"}
          </button>
        </div>
      ) : null}
      <p className="sr-only" role="status" aria-atomic="true">
        {creators.length ? `인플루언서 ${creators.length}명 표시` : ""}
      </p>
    </section>
  );
}

export function ExplorerCompareLink({ selection }: { selection: string[] }) {
  return (
    <Link
      to="/explore/compare"
      search={selection.length ? { creators: selection.join(",") } : {}}
      className="explorer-selection-link"
      preload={false}
    >
      <GitCompareArrows className="size-4" aria-hidden />
      AB 테스트
      {selection.length ? (
        <span
          className="explorer-selection-count"
          aria-label={`최대 ${DISCOVERY_COMPARISON_LIMIT}명 중 ${selection.length}명 선택`}
        >
          {selection.length}/{DISCOVERY_COMPARISON_LIMIT}
        </span>
      ) : null}
    </Link>
  );
}

export function AddToComparison({
  username,
  selected,
  onToggle,
  iconOnly = false,
}: {
  username: string;
  selected: boolean;
  onToggle: (username: string) => void;
  iconOnly?: boolean;
}) {
  const label = selected ? "비교에서 제외" : "비교에 추가";

  return (
    <button
      type="button"
      className={
        iconOnly ? "explorer-selection-toggle" : "explorer-selection-add"
      }
      aria-pressed={selected}
      aria-label={`@${username} ${label}`}
      title={iconOnly ? label : undefined}
      onClick={() => onToggle(username)}
    >
      {selected ? (
        <Check className="size-4" aria-hidden />
      ) : (
        <Plus className="size-4" aria-hidden />
      )}
      {iconOnly ? null : selected ? "비교에 추가됨" : "비교에 추가"}
    </button>
  );
}

function CreatorCard({ creator }: { creator: DiscoveryRecentCreator }) {
  const { username, followers } = creator;
  const handle = `@${username}`;
  const displayName = creator.name?.trim();
  const name =
    displayName && displayName !== username && displayName !== handle
      ? displayName
      : null;

  return (
    <Link
      to="/explore"
      search={{ creator: username }}
      preload={false}
      className="explorer-gallery-card"
    >
      <CreatorArtwork creator={creator} />
      <div className="explorer-gallery-details">
        <div className="explorer-gallery-text">
          <h3 title={name ?? handle}>{name ?? handle}</h3>
          {name ? <p title={handle}>{handle}</p> : null}
          {followers !== null ? <p>팔로워 {formatCount(followers)}명</p> : null}
        </div>
        <ArrowRight
          className="explorer-gallery-arrow size-4 shrink-0"
          aria-hidden
        />
      </div>
    </Link>
  );
}

function CreatorArtwork({ creator }: { creator: DiscoveryRecentCreator }) {
  const [failedUrls, setFailedUrls] = useState<string[]>([]);
  const source = [creator.coverUrl, creator.avatarUrl].find(
    (url): url is string =>
      url != null && url !== "" && !failedUrls.includes(url),
  );
  const initial =
    Array.from(
      (creator.name?.trim() || creator.username).replace(/^[@_.]+/, ""),
    )[0] ?? "@";

  return (
    <span className="explorer-gallery-art" aria-hidden="true">
      {source ? (
        <img
          key={source}
          src={source}
          alt=""
          decoding="async"
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedUrls((urls) => [...urls, source])}
        />
      ) : (
        <span>{initial.toUpperCase()}</span>
      )}
    </span>
  );
}
