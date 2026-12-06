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
          <p>확인된 수치만 모아 중앙값과 평균을 계산했어요.</p>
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
