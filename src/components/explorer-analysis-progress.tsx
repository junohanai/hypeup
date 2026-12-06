import type { CSSProperties } from "react";
import "./explorer-analysis-progress.css";

const pieces = [
  { position: "translate(60 24)", x: "0px", y: "-12px", delay: "0ms" },
  { position: "translate(42 33)", x: "-16px", y: "6px", delay: "95ms" },
  { position: "translate(78 33)", x: "16px", y: "6px", delay: "185ms" },
  { position: "translate(60 42)", x: "0px", y: "17px", delay: "275ms" },
];

export function ExplorerAnalysisProgress({
  title,
  fill,
}: {
  title: string;
  fill: number;
}) {
  const fraction = Number.isFinite(fill)
    ? Math.max(0, Math.min(100, fill)) / 100
    : 0;

  return (
    <div className="explorer-analysis-overlay">
      <div className="explorer-analysis-progress">
        <svg
          className="explorer-analysis-puzzle"
          viewBox="0 0 120 94"
          fill="none"
          aria-hidden="true"
          focusable="false"
        >
          {pieces.map(({ position, x, y, delay }) => (
            <g key={position} transform={position}>
              <g
                className="explorer-analysis-piece"
                style={
                  {
                    "--piece-x": x,
                    "--piece-y": y,
                    "--piece-delay": delay,
                  } as CSSProperties
                }
              >
                <path
                  className="explorer-analysis-piece-left"
                  d="M-18 1 0 10v18l-18-9Z"
                />
                <path
                  className="explorer-analysis-piece-right"
                  d="M0 10 18 1v18L0 28Z"
                />
                <path
                  className="explorer-analysis-piece-top"
                  d="m0-8 18 9-18 9-18-9Z"
                />
              </g>
            </g>
          ))}
        </svg>
        <p className="explorer-analysis-title" aria-hidden="true">
          {title}
        </p>
        <div
          className="explorer-analysis-track"
          role="progressbar"
          aria-label={title}
          style={{ "--explorer-analysis-fill": fraction } as CSSProperties}
        >
          <span className="explorer-analysis-fill" aria-hidden="true" />
        </div>
      </div>
    </div>
  );
}
