import { useState } from "react";
import { ArrowUpRight } from "lucide-react";
import {
  MIN_BENCHMARK_PEERS,
  requiredBenchmarkSample,
  type DiscoveryBenchmark,
} from "@/lib/instagram/discovery-benchmark";
import type { DiscoveryResult } from "@/lib/instagram/discovery";
import "./explorer-benchmark.css";

type Format = keyof DiscoveryBenchmark;
type Report = DiscoveryBenchmark[Format];
const names = { post: "일반 게시물", reel: "릴스" };
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 1 });
const rate = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 2 });
const percent = new Intl.NumberFormat("ko-KR", {
  style: "percent",
  maximumFractionDigits: 1,
});

function rankLabel(pos: NonNullable<Report["ranking"]>["position"]) {
  return pos.tied
    ? `${pos.total}곳 중 공동 ${pos.rank}위 · ${pos.tied + 1}곳 동점`
    : `${pos.total}곳 중 ${pos.rank}위 · 상위 약 ${pos.top}%`;
}
function reading(r: Report, kind: Format) {
  if (r.usual === null)
    return "이번 조회에서 댓글 수를 확인한 콘텐츠가 없어요.";
  const lines: string[] = [];
  const bench = r.ranking;
  if (bench) {
    const typical = `평소 댓글은 ${number.format(r.usual)}개예요.`;
    const gap = bench.usual ? r.usual / bench.usual - 1 : null;
    lines.push(
      gap !== null && Math.abs(gap) >= 0.05
        ? `평소 댓글은 ${number.format(r.usual)}개로, 비슷한 계정보다 약 ${Math.round(Math.abs(gap) * 100)}% ${gap > 0 ? "많아요" : "적어요"}.`
        : typical,
    );
    const best = r.leaders[0];
    if (
      best &&
      best.comments > r.usual &&
      bench.rankWithoutPeak === bench.position.rank
    ) {
      lines.push(
        `댓글이 가장 많았던 한 편(${number.format(best.comments)}개)을 빼도 순위가 같아요.`,
      );
    } else if (best && bench.rankWithoutPeak > bench.position.rank) {
      lines.push(
        `댓글이 가장 많았던 한 편을 빼면 ${bench.position.rank}위에서 ${bench.rankWithoutPeak}위로 내려가요.`,
      );
    }
  } else {
    lines.push(
      `이번에 확인한 ${names[kind]}의 평소 댓글은 ${number.format(r.usual)}개예요.`,
    );
  }
  if (r.known >= 12 && r.leaderShare !== null && r.leaderShare >= 0.5) {
    lines.push(
      `댓글의 ${percent.format(r.leaderShare)}가 반응이 컸던 ${r.leaders.length}편에 모였어요.`,
    );
  }
  if (kind === "reel" && r.density.sample >= 12 && r.density.usual !== null) {
    const rates = r.leaders.flatMap((item) =>
      item.views !== null && item.views > 0
        ? [(1000 * item.comments) / item.views]
        : [],
    );
    const strongest = Math.max(0, ...rates);
    if (strongest > 0 && strongest >= 2 * r.density.usual) {
      lines.push(
        `조회 1천 회당 댓글도 평소 ${rate.format(r.density.usual)}개에서, 반응이 컸던 릴스에서는 최고 ${rate.format(strongest)}개까지 나왔어요.`,
      );
    }
  }
  return lines.join(" ");
}

function metricText(v: number | null, unit = "개") {
  return v === null ? "—" : number.format(v) + unit;
}

function initialFormat({ post, reel }: DiscoveryBenchmark): Format {
  if (post.ranking) return "post";
  if (reel.ranking) return "reel";
  if (reel.eligible && !post.eligible) return "reel";
  return post.known || (!reel.known && post.total) ? "post" : "reel";
}

function BenchmarkHeading() {
  return (
    <h2>
      NFI{" "}
      <span className="explorer-benchmark-name">Net Follower Interaction</span>
    </h2>
  );
}

export function ExplorerBenchmark({
  report,
  result,
}: {
  report?: DiscoveryBenchmark;
  result: DiscoveryResult;
}) {
  const [selection, setSelection] = useState<Format | null>(null);
  if (!report || (!report.post.total && !report.reel.total)) {
    const reason =
      result.source === "lens"
        ? "이번 조회에서는 포트폴리오만 확인했어요. NFI는 인스타그램 게시물의 댓글을 기준으로 계산해요."
        : result.items.length
          ? "비교 결과를 불러오지 못했어요."
          : "이번 조회에서 댓글을 분석할 게시물을 찾지 못했어요.";
    return (
      <section className="explorer-benchmark" aria-label="NFI">
        <div className="explorer-performance-heading">
          <BenchmarkHeading />
        </div>
        <p className="explorer-benchmark-panel">{reason}</p>
      </section>
    );
  }
  const { followers } = result;
  const active =
    selection && report[selection].total ? selection : initialFormat(report);
  const r = report[active];
  const b = r.ranking;
  const rows = [
    ["평소 댓글", metricText(r.usual), metricText(b?.usual ?? null)],
    ...(b
      ? [
          [
            `댓글 ${number.format(b.threshold)}개 이상인 비율`,
            `${percent.format(b.hits / r.known)} (${b.hits}/${r.known}편)`,
            percent.format(b.hitShare),
          ],
        ]
      : []),
    [
      "반응 좋은 날의 댓글",
      metricText(r.strong),
      metricText(b?.strong ?? null),
    ],
    [
      "평소 좋아요",
      metricText(r.likes.usual),
      metricText(r.likes.benchmark?.usual ?? null),
    ],
    ...(active === "reel"
      ? [
          [
            `평소 조회수 · ${r.views.sample}편`,
            metricText(r.views.usual, "회"),
            metricText(r.views.benchmark?.usual ?? null, "회"),
          ],
          [
            `조회 1천 회당 댓글 · ${r.density.sample}편`,
            r.density.usual === null
              ? "—"
              : rate.format(r.density.usual) + "개",
            r.density.benchmark
              ? rate.format(r.density.benchmark.usual) + "개"
              : "—",
          ],
        ]
      : []),
  ];
  const required = requiredBenchmarkSample(r.total);
  const [status, reason] = !followers
    ? [
        "팔로워 수 미확인",
        "비슷한 규모의 계정을 찾으려면 팔로워 수가 필요해요.",
      ]
    : !r.eligible
      ? [
          "댓글 표본 부족",
          `${names[active]} ${r.total}편 중 ${r.known}편에서 댓글 수를 확인했어요. 이 계정의 NFI를 계산하려면 최소 ${required}편이 필요해요.`,
        ]
      : r.peerCount === null
        ? [
            "비교 데이터 확인 지연",
            "지금은 비교 계정의 수치를 불러올 수 없어요.",
          ]
        : [
            "비교 계정 부족",
            `팔로워 규모가 비슷한 비교 계정은 ${r.peerCount}곳이에요. NFI 계산에는 ${MIN_BENCHMARK_PEERS}곳이 필요해요.`,
          ];
  const hasBenchmark = Boolean(
    b || r.likes.benchmark || r.views.benchmark || r.density.benchmark,
  );
  const likesRank = r.likes.benchmark?.position;
  const examples = r.leaders.filter((e) => e.url);
  return (
    <section className="explorer-benchmark" aria-label="NFI">
      <div className="explorer-performance-heading">
        <div>
          <BenchmarkHeading />
          <p>
            계정을 열면 비슷한 팔로워 규모에서 댓글 반응이 얼마나 꾸준한지
            자동으로 비교해요.
          </p>
        </div>
        <div
          className="explorer-performance-filters"
          role="group"
          aria-label="NFI 콘텐츠 유형"
        >
          {(["post", "reel"] as const).map((k) => (
            <button
              key={k}
              type="button"
              disabled={!report[k].total}
              aria-pressed={active === k}
              onClick={() => setSelection(k)}
            >
              {names[k]}
            </button>
          ))}
        </div>
      </div>
      <div className="explorer-benchmark-panel">
        <div className="explorer-benchmark-summary">
          <div>
            <p className="explorer-benchmark-label">{names[active]} · NFI</p>
            {b ? (
              <>
                <div className="explorer-benchmark-score">
                  {number.format(b.score)}
                  <small>점</small>
                </div>
                <strong>{rankLabel(b.position)}</strong>
              </>
            ) : (
              <strong className="explorer-benchmark-unranked">{status}</strong>
            )}
          </div>
          <div>
            <p className="explorer-benchmark-reading">{reading(r, active)}</p>
            <p className="explorer-benchmark-meta">
              댓글 확인 {r.known}/{r.total}편
              {b
                ? ` · 비교 계정 ${b.position.total - 1}곳 · 팔로워 ${number.format(b.followerRange[0])}~${number.format(b.followerRange[1])}명`
                : ""}
            </p>
            {!b && <p className="explorer-benchmark-meta">{reason}</p>}
          </div>
        </div>
        <table
          className="explorer-benchmark-table"
          aria-label={names[active] + " 주요 지표"}
        >
          <thead>
            <tr>
              <th scope="col">게시물 한 편 기준</th>
              <th scope="col">이 계정</th>
              {hasBenchmark && <th scope="col">비슷한 계정</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, value, ref]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                <td>{value}</td>
                {hasBenchmark && <td>{ref}</td>}
              </tr>
            ))}
          </tbody>
        </table>
        {b &&
          likesRank &&
          !likesRank.tied &&
          !b.position.tied &&
          Math.abs(likesRank.top - b.position.top) >= 15 && (
            <p className="explorer-benchmark-note">
              평소 좋아요는 상위 약 {likesRank.top}%, NFI는 상위 약{" "}
              {b.position.top}%예요.{" "}
              {b.position.top < likesRank.top
                ? "댓글로 상품 문의를 받는 캠페인이라면 실제 댓글 내용도 함께 살펴보세요."
                : "좋아요 반응이 강점이에요. 댓글 참여가 목표라면 아래 게시물에서 어떤 반응이 나왔는지 살펴보세요."}
            </p>
          )}
        {examples.length > 0 && (
          <div className="explorer-benchmark-examples">
            <h3>댓글 반응이 컸던 {names[active]}</h3>
            <ul>
              {examples.map((e) => (
                <li key={e.url}>
                  <a href={e.url!} target="_blank" rel="noopener noreferrer">
                    <strong>댓글 {number.format(e.comments)}개</strong>
                    <span>
                      {e.likes !== null && `좋아요 ${number.format(e.likes)}개`}
                      {e.views !== null &&
                        `${e.likes !== null ? " · " : ""}조회 ${number.format(e.views)}회`}
                      {e.views !== null && e.views > 0
                        ? ` · 조회 1천 회당 댓글 ${rate.format((1000 * e.comments) / e.views)}개`
                        : ""}
                    </span>
                    <ArrowUpRight size={15} aria-hidden />
                  </a>
                </li>
              ))}
            </ul>
          </div>
        )}
        {r.usualExample?.url && (
          <a
            className="explorer-benchmark-typical"
            href={r.usualExample.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            평소 수준의 {names[active]} 보기 · 댓글{" "}
            {number.format(r.usualExample.comments)}개{" "}
            <ArrowUpRight size={14} aria-hidden />
          </a>
        )}
        <details className="explorer-benchmark-method">
          <summary>점수와 비교 기준</summary>
          <p>
            일반 게시물과 릴스는 따로 계산해요. 각 형식에서 댓글 수가 확인된
            콘텐츠가 12편 이상이고 수집분의 60% 이상이어야 해요. 최근 30일 안에
            렌즈가 분석한 계정 중 팔로워가 절반~두 배인 계정을 찾아요. 형식과
            지표별로 표본이 충분한 계정 중 가장 가까운 50곳까지 비교해요. 댓글과
            좋아요, 조회수는 팔로워 규모를 이 계정에 맞춰 환산했어요.
          </p>
          <p>
            팔로워 1천 명당 평소 댓글(중앙값)에 50%, 비교 계정의 게시물 중 상위
            20% 기준을 넘긴 빈도에 30%, 반응 좋은 날의 댓글(상위 15% 경계)에
            20%를 둬요. 세 항목의 백분위로 점수를 낸 뒤 다시 순위를 매겨요.
            댓글에는 작성자 답글이나 같은 사람의 반복 참여가 포함될 수 있어요.
          </p>
        </details>
      </div>
    </section>
  );
}
