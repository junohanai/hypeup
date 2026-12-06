import { useId, useMemo, useState } from "react";
import type { DiscoveryResult } from "@/lib/instagram/discovery";
import {
  MIN_OUTLIER_SAMPLE,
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
const metricLabels = [
  { id: "likes", label: "좋아요" },
  { id: "comments", label: "댓글" },
  { id: "views", label: "조회수" },
] as const;

export function ExplorerPerformance({ result }: { result: DiscoveryResult }) {
  const id = useId();
  const [requestedKind, setRequestedKind] =
    useState<DiscoveryPerformanceKind>("all");
  const hasPosts = result.items.some((item) => item.kind === "post");
  const hasReels = result.items.some((item) => item.kind === "reel");
  const enabled = { all: true, post: hasPosts, reel: hasReels };
  const kind = enabled[requestedKind] ? requestedKind : "all";
  const performance = useMemo(
    () => summarizeDiscoveryPerformance(result, kind),
    [result, kind],
  );

  return (
    <section className="explorer-performance" aria-labelledby={`${id}-heading`}>
      <div className="explorer-performance-heading">
        <div>
          <h2 id={`${id}-heading`}>게시물 한 건 기준</h2>
          <p>확인된 콘텐츠를 기준으로 지표별 중앙값과 평균을 계산했어요.</p>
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
          지표를 {MIN_OUTLIER_SAMPLE}개 이상 확인하면, 1사분위수에서 사분위
          범위의 1.5배를 뺀 값보다 작거나 3사분위수에 1.5배를 더한 값보다 큰
          수치를 제외해 평균을 다시 계산해요. 사분위수는 R의 Type 7 방식으로
          보간해요. 1·3사분위수가 같으면 그 값만 포함해요.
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
          <p>
            콘텐츠당 좋아요와 댓글의 중앙값을 팔로워 수로 나눠 1,000명 기준으로
            환산했어요. 비팔로워의 반응도 포함되며, 이 수치만으로 팔로워 구매
            여부를 판단할 수 없어요.
          </p>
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
          ROP는 좋아요와 댓글이 모두 확인된 콘텐츠당 평균 반응을 팔로워 수로
          나눈 값이에요. 같은 사람의 여러 반응도 포함해요.
        </p>
      </div>
    </section>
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
          ? `확인된 콘텐츠 ${MIN_OUTLIER_SAMPLE}개부터 이상치 제외 평균을 계산해요.`
          : `${count.format(sample - excluded)}개 기준 · ${count.format(excluded)}개 제외${q1 === q3 ? " · 사분위 범위 0" : ""}`}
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
