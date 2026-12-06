import { useId, useMemo, useState, type CSSProperties } from "react";
import {
  budgetAtSliderPosition,
  DEFAULT_DISCOVERY_BUDGET,
  DEFAULT_DISCOVERY_UNIT_COST,
  DISCOVERY_BUDGET_ANCHORS,
  DISCOVERY_BUDGET_MAX,
  DISCOVERY_BUDGET_SLIDER_MAX,
  estimateDiscoveryBudget,
  sliderPositionAtBudget,
} from "@/lib/instagram/discovery-budget";
import { summarizeDiscovery } from "@/lib/instagram/discovery-metrics";
import type { DiscoveryResult } from "@/lib/instagram/discovery";
import "./explorer-budget.css";

const integer = new Intl.NumberFormat("ko-KR");
const metrics = [
  { key: "views", label: "예상 조회수" },
  { key: "likes", label: "예상 좋아요" },
  { key: "comments", label: "예상 댓글" },
] as const;

function readWon(value: string, minimum: number): number | null {
  const parsed = Number(value);
  return value.trim() &&
    Number.isSafeInteger(parsed) &&
    parsed >= minimum &&
    parsed <= DISCOVERY_BUDGET_MAX
    ? parsed
    : null;
}

function formatEstimate(count: number): string {
  if (count > 0 && count < 1) return "1 미만";
  return integer.format(Math.round(count));
}

export function ExplorerBudget({ result }: { result: DiscoveryResult }) {
  const id = useId();
  const [budgetText, setBudgetText] = useState(
    String(DEFAULT_DISCOVERY_BUDGET),
  );
  const [unitCostText, setUnitCostText] = useState(
    String(DEFAULT_DISCOVERY_UNIT_COST),
  );
  const summary = useMemo(() => summarizeDiscovery(result), [result]);
  const budget = readWon(budgetText, 0);
  const unitCost = readWon(unitCostText, 1);
  const sliderPosition = sliderPositionAtBudget(budget ?? 0);
  const estimate = estimateDiscoveryBudget(summary, budget, unitCost);

  return (
    <section className="explorer-budget" aria-labelledby={`${id}-heading`}>
      <div className="explorer-budget-heading">
        <h2 id={`${id}-heading`}>예산별 성과 추정</h2>
        <p id={`${id}-description`}>
          분석된 콘텐츠 평균을 예산으로 환산한 참고용 추정치입니다.
        </p>
      </div>

      <div className="explorer-budget-panel">
        <div className="explorer-budget-controls">
          <div className="explorer-budget-gauge">
            <div className="explorer-budget-gauge-heading">
              <label htmlFor={`${id}-slider`}>예산</label>
              <span className="explorer-budget-amount">
                {budget === null ? "—" : `₩${integer.format(budget)}`}
              </span>
            </div>
            <input
              id={`${id}-slider`}
              className="explorer-budget-range"
              type="range"
              min={0}
              max={DISCOVERY_BUDGET_SLIDER_MAX}
              step={1}
              value={sliderPosition}
              aria-valuetext={`${integer.format(budget ?? 0)}원`}
              aria-controls={`${id}-estimates`}
              style={
                {
                  "--budget-position": `${(sliderPosition / DISCOVERY_BUDGET_SLIDER_MAX) * 100}%`,
                } as CSSProperties
              }
              onChange={(event) =>
                setBudgetText(
                  String(budgetAtSliderPosition(event.target.valueAsNumber)),
                )
              }
            />
            <div className="explorer-budget-scale" aria-hidden="true">
              {DISCOVERY_BUDGET_ANCHORS.map((value, index) => (
                <span
                  key={value}
                  style={{
                    left: `${(index / (DISCOVERY_BUDGET_ANCHORS.length - 1)) * 100}%`,
                  }}
                >
                  {value === 0 ? "0원" : `${integer.format(value / 10_000)}만`}
                </span>
              ))}
            </div>
          </div>

          <div className="explorer-budget-fields">
            <div className="explorer-budget-field">
              <label htmlFor={`${id}-exact`}>
                예산 직접 입력<span className="sr-only"> (원)</span>
              </label>
              <div className="explorer-budget-field-input">
                <input
                  id={`${id}-exact`}
                  type="number"
                  inputMode="numeric"
                  min={0}
                  max={DISCOVERY_BUDGET_MAX}
                  step={1}
                  value={budgetText}
                  aria-invalid={budget === null}
                  aria-describedby={
                    budget === null ? `${id}-budget-error` : undefined
                  }
                  onChange={(event) => setBudgetText(event.target.value)}
                />
                <span aria-hidden="true">원</span>
              </div>
              {budget === null ? (
                <small id={`${id}-budget-error`}>
                  0~1,000만원의 예산을 입력하세요.
                </small>
              ) : null}
            </div>
            <div className="explorer-budget-field">
              <label htmlFor={`${id}-cost`}>
                콘텐츠 1건당 가정 비용<span className="sr-only"> (원)</span>
              </label>
              <div className="explorer-budget-field-input">
                <input
                  id={`${id}-cost`}
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={DISCOVERY_BUDGET_MAX}
                  step={1}
                  value={unitCostText}
                  aria-invalid={unitCost === null}
                  aria-describedby={
                    unitCost === null ? `${id}-cost-error` : undefined
                  }
                  onChange={(event) => setUnitCostText(event.target.value)}
                />
                <span aria-hidden="true">원</span>
              </div>
              {unitCost === null ? (
                <small id={`${id}-cost-error`}>
                  1원~1,000만원의 가정 비용을 입력하세요.
                </small>
              ) : null}
            </div>
          </div>
        </div>

        <dl
          id={`${id}-estimates`}
          className="explorer-budget-estimates"
          aria-label="예산별 예상 성과"
          aria-describedby={`${id}-description`}
        >
          {metrics.map(({ key, label }) => {
            const { count, sample } = estimate[key];
            return (
              <div key={key}>
                <dt>{label}</dt>
                <dd
                  className="explorer-budget-estimate-number"
                  data-missing={count === null}
                >
                  {count === null ? (
                    <>
                      <span aria-hidden="true">—</span>
                      <span className="sr-only">추정할 수 없음</span>
                    </>
                  ) : (
                    formatEstimate(count)
                  )}
                </dd>
                <dd className="explorer-budget-sample">
                  {sample
                    ? `확인된 콘텐츠 ${integer.format(sample)}개`
                    : "공개 수치 없음"}
                </dd>
              </div>
            );
          })}
        </dl>
      </div>
      <p className="explorer-budget-note">
        예산을 가정 비용으로 나눈 뒤 지표별로 확인된 콘텐츠의 평균을 곱해요.
        실제 단가와 성과는 달라질 수 있어요.
      </p>
    </section>
  );
}
