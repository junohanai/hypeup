import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight } from "lucide-react";
import { formatCount } from "@/lib/hypeup/format";
import type { DiscoveryRecentCreator } from "@/lib/instagram/discovery-gallery";

export function ExplorerGallery({
  creators,
}: {
  creators: readonly DiscoveryRecentCreator[];
}) {
  return (
    <section
      className="explorer-gallery"
      aria-labelledby="explorer-gallery-heading"
    >
      <h2 id="explorer-gallery-heading">최근 조회한 크리에이터</h2>
      {creators.length ? (
        <ul className="explorer-gallery-grid">
          {creators.map((creator) => (
            <li key={creator.username}>
              <CreatorCard creator={creator} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="explorer-gallery-empty">
          조회를 마친 크리에이터를 이곳에서 다시 열 수 있어요.
        </p>
      )}
    </section>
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
