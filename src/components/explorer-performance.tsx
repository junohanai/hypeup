import { useId, useMemo, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import type { DiscoveryResult } from "@/lib/instagram/discovery";
import {
  MIN_ACTIVE_CONTENT_SAMPLE,
  MIN_OUTLIER_SAMPLE,
  rankDiscoveryActiveContent,
  summarizeDiscoveryActiveRates,
  summarizeDiscoveryPerformance,
  type DiscoveryDistribution,
  type DiscoveryPerformanceKind,
} from "@/lib/instagram/discovery-performance";
import "./explorer-performance.css";

const count = new Intl.NumberFormat("ko-KR");
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 2,
});
const kindChoices = [
  { id: "all", label: "전체" },
  { id: "post", label: "게시물" },
  { id: "reel", label: "릴스" },
] as const;
const scopeChoices = [
  { id: "all", label: "전체 성과" },
  { id: "top", label: "상위 10%" },
] as const;
const metricLabels = [
  { id: "likes", label: "좋아요" },
  { id: "comments", label: "댓글" },
  { id: "views", label: "조회수" },
] as const;
const rateLabels = {
  views: "조회 1,000회당 댓글",
  likes: "좋아요 100개당 댓글",
};
const instagramContent =
  /^https:\/\/www\.instagram\.com\/(?:p|reel)\/[\w-]+\/$/;

type PerformanceScope = (typeof scopeChoices)[number]["id"];
type ActiveContent = ReturnType<typeof rankDiscoveryActiveContent>;
type ActiveRates = ReturnType<typeof summarizeDiscoveryActiveRates>;

export function ExplorerPerformance({ result }: { result: DiscoveryResult }) {
  return <CreatorPerformance key={result.username} result={result} />;
}

function CreatorPerformance({ result }: { result: DiscoveryResult }) {
  const id = useId();
  const [requestedKind, setRequestedKind] =
    useState<DiscoveryPerformanceKind>("all");
  const [scope, setScope] = useState<PerformanceScope>("all");
  const hasPosts = result.items.some((item) => item.kind === "post");
  const hasReels = result.items.some((item) => item.kind === "reel");
  const enabled = { all: true, post: hasPosts, reel: hasReels };
  const kind = enabled[requestedKind] ? requestedKind : "all";
  const { ranked, performance, rates } = useMemo(() => {
    const ranked =
      scope === "top" ? rankDiscoveryActiveContent(result, kind) : null;
    const items = ranked
      ? ranked.top.map(({ item }) => item)
      : kind === "all"
        ? result.items
        : result.items.filter((item) => item.kind === kind);
    const sample = items === result.items ? result : { ...result, items };
    return {
      ranked,
      performance: summarizeDiscoveryPerformance(sample),
      rates: summarizeDiscoveryActiveRates(items),
    };
  }, [result, kind, scope]);

  return (
    <section className="explorer-performance" aria-labelledby={`${id}-heading`}>
      <div className="explorer-performance-heading">
        <div>
          <h2 id={`${id}-heading`}>게시물 한 건 기준</h2>
          <p>
            {scope === "top"
              ? "댓글 반응이 높은 콘텐츠만 골라 성과를 다시 봐요."
              : "확인된 수치만 모아 중앙값과 평균을 계산했어요."}
          </p>
        </div>
        <div className="explorer-performance-controls">
          <div
            className="explorer-performance-filters explorer-performance-scopes"
            role="group"
            aria-label="성과 집계 범위"
          >
            {scopeChoices.map(({ id: choice, label }) => (
              <button
                key={choice}
                type="button"
                data-scope={choice}
                aria-controls={`${id}-scope-panel`}
                aria-pressed={choice === scope}
                onClick={() => setScope(choice)}
              >
                {label}
              </button>
            ))}
          </div>
          {hasPosts || hasReels ? (
            <div
              className="explorer-performance-filters"
              role="group"
              aria-label="성과 요약 콘텐츠 유형"
            >
              {kindChoices.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  disabled={!enabled[id]}
                  aria-pressed={id === kind}
                  onClick={() => setRequestedKind(id)}
                >
                  {label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div id={`${id}-scope-panel`}>
        {ranked ? (
          <RankedContent ranked={ranked} source={result.source} />
        ) : null}
        {ranked && !ranked.top.length ? null : (
          <>
            <CommentRateSummary rates={rates} />
            <PerformanceSummary performance={performance} />
          </>
        )}
      </div>
    </section>
  );
}

function CommentRateSummary({ rates }: { rates: ActiveRates }) {
  const id = useId();
  return (
    <section className="explorer-performance-rates" aria-labelledby={id}>
      <div className="explorer-performance-rates-intro">
        <h3 id={id}>기준별 댓글 반응</h3>
        <p>콘텐츠마다 계산한 댓글 비율의 중앙값이에요.</p>
      </div>
      <dl className="explorer-performance-rate-values">
        {(
          [
            ["views", rates.commentsPerThousandViews, rates.viewSample],
            ["likes", rates.commentsPerHundredLikes, rates.likeSample],
          ] as const
        ).map(([key, value, sample]) => (
          <div key={key} data-comment-rate={key}>
            <dt>{rateLabels[key]}</dt>
            <dd>
              <PerformanceValue value={value} />
            </dd>
            <dd className="explorer-performance-rate-sample">
              {sample ? `${count.format(sample)}개 기준` : "확인된 수치 없음"}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function RankedContent({
  ranked,
  source,
}: {
  ranked: ActiveContent;
  source: DiscoveryResult["source"];
}) {
  const id = useId();
  return (
    <section className="explorer-performance-ranked" aria-labelledby={id}>
      <div className="explorer-performance-ranked-heading">
        <div>
          <h3 id={id}>댓글 반응 상위 콘텐츠</h3>
          <p>
            릴스는 조회수, 게시물은 좋아요 대비 댓글에 가장 큰 비중을 둬요. 댓글
            수와 조회수·좋아요 규모도 함께 봐요.
          </p>
        </div>
        <p className="explorer-performance-ranked-sample">
          수집 {count.format(ranked.collected)}개 · 비교{" "}
          {count.format(ranked.rankedCount)}개
          {ranked.top.length
            ? ` · 상위 ${count.format(ranked.top.length)}개`
            : ""}
        </p>
      </div>
      {ranked.top.length ? (
        <ol
          className="explorer-performance-ranked-list"
          role="list"
          aria-label="댓글 반응 순위"
        >
          {ranked.top.map(
            (
              { item, commentsPerThousandViews, commentsPerHundredLikes },
              index,
            ) => {
              const rank = index + 1;
              const kindLabel = item.kind === "reel" ? "릴스" : "게시물";
              const title = item.title?.trim() || `${kindLabel} 원본 보기`;
              return (
                <li
                  key={item.id}
                  className="explorer-performance-ranked-row"
                  data-top-rank={rank}
                  data-top-content-id={item.id}
                >
                  <div className="explorer-performance-ranked-identity">
                    <span
                      className="explorer-performance-rank"
                      aria-hidden="true"
                    >
                      {String(rank).padStart(2, "0")}
                    </span>
                    <div className="explorer-performance-ranked-title">
                      <span>{kindLabel}</span>
                      {instagramContent.test(item.url) ? (
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <span>{title}</span>
                          <ArrowUpRight size={14} aria-hidden="true" />
                          <span className="sr-only">
                            {" "}
                            ({rank}위, Instagram, 새 창)
                          </span>
                        </a>
                      ) : (
                        <span>{item.title?.trim() || "콘텐츠"}</span>
                      )}
                    </div>
                  </div>
                  <dl
                    className="explorer-performance-ranked-counts"
                    aria-label="확인된 수치"
                  >
                    {metricLabels.map(({ id, label }) => (
                      <div key={id}>
                        <dt>{label}</dt>
                        <dd>
                          <PerformanceValue value={item[id]} />
                        </dd>
                      </div>
                    ))}
                  </dl>
                  <dl
                    className="explorer-performance-ranked-rates"
                    aria-label="기준별 댓글 수"
                  >
                    <div data-top-comment-rate="views">
                      <dt>{rateLabels.views}</dt>
                      <dd>
                        <strong>
                          <PerformanceValue value={commentsPerThousandViews} />
                        </strong>
                      </dd>
                    </div>
                    <div data-top-comment-rate="likes">
                      <dt>{rateLabels.likes}</dt>
                      <dd>
                        <strong>
                          <PerformanceValue value={commentsPerHundredLikes} />
                        </strong>
                      </dd>
                    </div>
                  </dl>
                </li>
              );
            },
          )}
        </ol>
      ) : (
        <p className="explorer-performance-ranked-empty" role="status">
          {source === "lens"
            ? "선택해서 공개한 Lens 포트폴리오에는 상위 10%를 표시하지 않아요."
            : `같은 유형에서 수치가 확인된 콘텐츠가 ${MIN_ACTIVE_CONTENT_SAMPLE}개 이상이고 비교할 댓글 반응이 있을 때 표시해요.`}
        </p>
      )}
      {ranked.top.length ? (
        <p className="explorer-performance-ranked-method">
          수치가 확인된 콘텐츠가 {MIN_ACTIVE_CONTENT_SAMPLE}개 이상인 유형만
          비교한 뒤, 전체 비교 대상 {MIN_ACTIVE_CONTENT_SAMPLE}개당 상위 1개를
          골라요. 조회수나 좋아요가 아주 적은 콘텐츠는 순위를 매길 때 댓글
          비율을 보정해요.
        </p>
      ) : null}
    </section>
  );
}

function PerformanceSummary({
  performance,
}: {
  performance: ReturnType<typeof summarizeDiscoveryPerformance>;
}) {
  return (
    <>
      <div className="explorer-performance-grid">
        {metricLabels.map(({ id, label }) => (
          <DistributionCard
            key={id}
            label={label}
            distribution={performance.metrics[id]}
          />
        ))}
      </div>

      <details className="explorer-performance-method">
        <summary>이상치 제외 기준</summary>
        <p>
          수치가 {MIN_OUTLIER_SAMPLE}개 이상이면 중앙 50% 범위 양쪽으로 그 폭의
          1.5배를 벗어난 값을 빼고 평균을 다시 계산해요.
        </p>
        <a
          href="https://itl.nist.gov/div898/handbook/prc/section1/prc16.htm"
          target="_blank"
          rel="noopener noreferrer"
        >
          NIST 이상치 기준
        </a>
      </details>

      <div className="explorer-performance-audience">
        <div>
          <h3>팔로워 대비 반응</h3>
          <p>좋아요와 댓글의 중앙값을 팔로워 1,000명 기준으로 맞췄어요.</p>
        </div>
        <dl className="explorer-performance-audience-values">
          <div>
            <dt>1,000명당 좋아요</dt>
            <dd>
              <PerformanceValue value={performance.audience.likesPerThousand} />
            </dd>
          </div>
          <div>
            <dt>1,000명당 댓글</dt>
            <dd>
              <PerformanceValue
                value={performance.audience.commentsPerThousand}
              />
            </dd>
          </div>
          <div>
            <dt>ROP (게시물당 반응률)</dt>
            <dd>
              <PerformanceValue value={performance.rop} isPercent />
            </dd>
            <dd className="explorer-performance-rop-sample">
              좋아요·댓글 모두 확인 {count.format(performance.ropSample)}개
            </dd>
          </div>
        </dl>
        <p>
          ROP는 콘텐츠 한 건의 평균 반응(좋아요와 댓글 합계)을 팔로워 수로 나눈
          비율이에요.
        </p>
      </div>
    </>
  );
}

function DistributionCard({
  label,
  distribution,
}: {
  label: string;
  distribution: DiscoveryDistribution;
}) {
  const { sample, q1, median, q3, mean, adjustedMean, excluded } = distribution;
  return (
    <div className="explorer-performance-card">
      <div className="explorer-performance-card-heading">
        <h3>{label}</h3>
        <p>{sample ? `${count.format(sample)}개 확인` : "확인된 수치 없음"}</p>
      </div>
      <dl className="explorer-performance-card-values">
        <div className="explorer-performance-median">
          <dt>중앙값</dt>
          <dd>
            <PerformanceValue value={median} />
          </dd>
        </div>
        <div>
          <dt>평균</dt>
          <dd>
            <PerformanceValue value={mean} />
          </dd>
        </div>
        <div>
          <dt>이상치 제외 평균</dt>
          <dd>
            <PerformanceValue value={adjustedMean} />
          </dd>
        </div>
      </dl>
      <p className="explorer-performance-sample">
        {adjustedMean === null
          ? `수치 ${MIN_OUTLIER_SAMPLE}개부터 표시해요.`
          : `${count.format(sample - excluded)}개 반영 · ${count.format(excluded)}개 제외${q1 === q3 ? " · 중앙 50%가 같은 값" : ""}`}
      </p>
    </div>
  );
}

function PerformanceValue({
  value,
  isPercent = false,
}: {
  value: number | null;
  isPercent?: boolean;
}) {
  if (value === null) {
    return (
      <>
        <span aria-hidden="true">—</span>
        <span className="sr-only">확인할 수 없음</span>
      </>
    );
  }
  if (value > 0 && value < (isPercent ? 0.0001 : 0.01)) {
    return isPercent ? "0.01% 미만" : "0.01 미만";
  }
  return (isPercent ? percent : number).format(value);
}
