import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, Check, GitCompareArrows, Plus } from "lucide-react";
import { formatCount } from "@/lib/hypeup/format";
import type { DiscoveryRecentCreator } from "@/lib/instagram/discovery-gallery";
import { DISCOVERY_COMPARISON_LIMIT } from "@/lib/instagram/discovery";

export function ExplorerGallery({
  creators,
  selection,
  onToggleCompare,
}: {
  creators: readonly DiscoveryRecentCreator[];
  selection: string[];
  onToggleCompare: (username: string) => void;
}) {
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
        <ul className="explorer-gallery-grid">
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
      ) : (
        <p className="explorer-gallery-empty">
          조회된 인플루언서를 이곳에서 다시 열 수 있어요.
        </p>
      )}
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
