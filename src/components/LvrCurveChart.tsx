import type { DecayCurvePoint, LvrCurvePoint } from "../lib/riskAnalytics";

interface LvrChartProps {
  lvrPoints: LvrCurvePoint[];
  decayPoints: DecayCurvePoint[];
  currentPrice: number;
  currentPoolUsdc: number;
  currentTimeFraction: number;
}

export function LvrCurveChart({
  lvrPoints,
  decayPoints,
  currentPrice,
  currentPoolUsdc,
  currentTimeFraction,
}: LvrChartProps) {
  const width = 460;
  const height = 220;
  const pad = { top: 18, right: 16, bottom: 30, left: 48 };
  const innerW = width - pad.left - pad.right;
  const innerH = height - pad.top - pad.bottom;

  const maxV = Math.max(
    ...lvrPoints.map((p) => p.valueUsdc),
    currentPoolUsdc,
    1,
  );

  const lvrPath = lvrPoints
    .map((pt, idx) => {
      const x = pad.left + pt.price * innerW;
      const y = pad.top + innerH - (pt.valueUsdc / maxV) * innerH;
      return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const curX = pad.left + Math.min(1, Math.max(0, currentPrice)) * innerW;
  const curY =
    pad.top +
    innerH -
    (Math.min(maxV, Math.max(0, currentPoolUsdc)) / maxV) * innerH;

  const lDecayPath = decayPoints
    .map((pt, idx) => {
      const x = pad.left + pt.timeFraction * innerW;
      const y = pad.top + innerH - pt.liquidityRatio * innerH;
      return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const vDecayPath = decayPoints
    .map((pt, idx) => {
      const x = pad.left + pt.timeFraction * innerW;
      const y = pad.top + innerH - pt.expectedPoolFraction * innerH;
      return `${idx === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");

  const tFrac = Math.min(1, Math.max(0, currentTimeFraction));
  const curTimeX = pad.left + tFrac * innerW;
  const curLFrac = Math.sqrt(Math.max(1 - tFrac, 0));
  const curTimeY = pad.top + innerH - curLFrac * innerH;

  return (
    <div className="chart-grid">
      <div className="card">
        <div className="kpi-label">Pool Value Curve V(P) = L · φ(Φ⁻¹(P))</div>
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" aria-label="pm-AMM Pool Value Curve">
          <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + innerH} stroke="#dad6ca" />
          <line
            x1={pad.left}
            y1={pad.top + innerH}
            x2={pad.left + innerW}
            y2={pad.top + innerH}
            stroke="#dad6ca"
          />
          <path d={lvrPath} fill="none" stroke="#067a52" strokeWidth="2.4" />
          <circle cx={curX} cy={curY} r="5" fill="#08d58b" stroke="#111111" strokeWidth="1.5" />
          <text x={pad.left} y={height - 8} fontSize="10" fill="#5f5f5a">
            P = 0%
          </text>
          <text x={pad.left + innerW / 2 - 20} y={height - 8} fontSize="10" fill="#5f5f5a">
            50% (Peak)
          </text>
          <text x={pad.left + innerW - 36} y={height - 8} fontSize="10" fill="#5f5f5a">
            100%
          </text>
          <text x={6} y={pad.top + 10} fontSize="10" fill="#5f5f5a">
            ${maxV.toFixed(0)}
          </text>
          <text x={6} y={pad.top + innerH} fontSize="10" fill="#5f5f5a">
            $0
          </text>
        </svg>
        <div className="kpi-sub">
          Uniform LVR concentrates liquidity near 50% ({(currentPrice * 100).toFixed(1)}% current → $
          {currentPoolUsdc.toFixed(2)} pool).
        </div>
      </div>

      <div className="card">
        <div className="kpi-label">Dynamic pm-AMM Schedule Lₜ/L₀ = √(1 − t/T)</div>
        <svg viewBox={`0 0 ${width} ${height}`} width="100%" aria-label="Dynamic pm-AMM Decay Schedule">
          <line x1={pad.left} y1={pad.top} x2={pad.left} y2={pad.top + innerH} stroke="#dad6ca" />
          <line
            x1={pad.left}
            y1={pad.top + innerH}
            x2={pad.left + innerW}
            y2={pad.top + innerH}
            stroke="#dad6ca"
          />
          <path d={lDecayPath} fill="none" stroke="#067a52" strokeWidth="2.4" />
          <path
            d={vDecayPath}
            fill="none"
            stroke="#111111"
            strokeWidth="1.8"
            strokeDasharray="5 4"
          />
          <circle cx={curTimeX} cy={curTimeY} r="5" fill="#08d58b" stroke="#111111" strokeWidth="1.5" />
          <text x={pad.left} y={height - 8} fontSize="10" fill="#5f5f5a">
            Start (t=0)
          </text>
          <text x={pad.left + innerW - 46} y={height - 8} fontSize="10" fill="#5f5f5a">
            Expiry (T)
          </text>
          <text x={8} y={pad.top + 10} fontSize="10" fill="#5f5f5a">
            100%
          </text>
          <text x={14} y={pad.top + innerH} fontSize="10" fill="#5f5f5a">
            0%
          </text>
        </svg>
        <div className="kpi-sub">
          Solid green: remaining L_eff ratio ({(curLFrac * 100).toFixed(1)}%). Dashed: E[V_t]/V_0 = 1 − t/T.
        </div>
      </div>
    </div>
  );
}
