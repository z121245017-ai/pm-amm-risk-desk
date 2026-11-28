import {
  decodeName,
  type GroupMarketAccount,
  type MarketAccount,
} from "@pm-amm/sdk";
import {
  expectedDailyLvr,
  expectedDriftAfterBet,
  expectedTerminalWealth,
  groupDriftPct,
  i80f48ToNumber,
  phi,
  phiInv,
  poolValue,
  sumProbabilities,
} from "@pm-amm/sdk/math";
import { marketState, simulateUsdcSwapStep } from "./pm-amm-helpers.ts";

const RAW_USDC = 1_000_000;
const bnToNum = (v: { toString(): string } | number | bigint): number =>
  typeof v === "number" ? v : Number(v.toString());

export interface MarketRiskSnapshot {
  pda: string;
  marketId: number;
  title: string;
  priceYes: number;
  priceNo: number;
  lZero: number;
  lEff: number;
  reserveYesUsdc: number;
  reserveNoUsdc: number;
  poolValueUsdc: number;
  dailyLvrUsdc: number;
  dailyLvrPct: number;
  terminalWealth50PctUsdc: number;
  startTs: number;
  endTs: number;
  secondsLeft: number;
  totalLpShares: number;
  isActive: boolean;
  isExpired: boolean;
  isResolved: boolean;
  winner: "yes" | "no" | null;
  groupPda: string | null;
  rawAccount: MarketAccount;
}

export interface GroupLegDetail {
  index: number;
  marketPda: string;
  title: string;
  priceYes: number;
  lEffUsdc: number;
  isActive: boolean;
}

export interface GroupCoherenceSnapshot {
  groupPda: string;
  groupId: number;
  title: string;
  legCount: number;
  resolved: boolean;
  winningLeg: number;
  sumProbabilities: number;
  driftPct: number;
  recommendedAction: {
    legIndex: number;
    marketPda: string;
    direction: "usdcToYes" | "usdcToNo";
    suggestedBetUsdc: number;
    projectedDriftPct: number;
    reason: string;
  } | null;
  legs: GroupLegDetail[];
}

export interface LvrCurvePoint {
  price: number;
  valueRatio: number;
  valueUsdc: number;
}

export interface DecayCurvePoint {
  timeFraction: number;
  liquidityRatio: number;
  expectedPoolFraction: number;
}

const DEFAULT_PUBKEY_STR = "11111111111111111111111111111111";

export function decodeMarketLabel(raw: number[]): string {
  const text = decodeName(raw).trim();
  return text.length > 0 ? text : "Untitled Market";
}

/** Analyze a single on-chain pm-AMM market at `nowSecs`. */
export function analyzeMarketRisk(
  pda: string,
  account: MarketAccount,
  nowSecs = Math.floor(Date.now() / 1000),
): MarketRiskSnapshot {
  const state = marketState(account, nowSecs);
  const lZeroRaw = i80f48ToNumber(account.lZero);
  const lEffUsdc = state.lEff / RAW_USDC;
  const clampedPrice = Math.min(0.995, Math.max(0.005, state.price));

  const currentPoolUsdc =
    lEffUsdc > 0 && !state.resolved ? poolValue(clampedPrice, lEffUsdc) : 0;
  const dailyLvrUsdc =
    lEffUsdc > 0 && state.secondsLeft > 0 && !state.resolved
      ? expectedDailyLvr(clampedPrice, lEffUsdc, state.secondsLeft)
      : 0;
  const dailyLvrPct =
    currentPoolUsdc > 0 ? (dailyLvrUsdc / currentPoolUsdc) * 100 : 0;

  const groupStr = account.group.toBase58();
  const groupPda = groupStr === DEFAULT_PUBKEY_STR ? null : groupStr;

  return {
    pda,
    marketId: bnToNum(account.marketId),
    title: decodeMarketLabel(account.name),
    priceYes: state.price,
    priceNo: 1 - state.price,
    lZero: lZeroRaw / RAW_USDC,
    lEff: lEffUsdc,
    reserveYesUsdc: state.x / RAW_USDC,
    reserveNoUsdc: state.y / RAW_USDC,
    poolValueUsdc: currentPoolUsdc,
    dailyLvrUsdc,
    dailyLvrPct,
    terminalWealth50PctUsdc: expectedTerminalWealth(currentPoolUsdc),
    startTs: bnToNum(account.startTs),
    endTs: bnToNum(account.endTs),
    secondsLeft: state.secondsLeft,
    totalLpShares: bnToNum(account.totalLpShares) / RAW_USDC,
    isActive: !state.resolved && !state.expired,
    isExpired: state.expired,
    isResolved: state.resolved,
    winner: state.winner,
    groupPda,
    rawAccount: account,
  };
}

/** Generate points on Paradigm's V(P) = L * phi(Phi^-1(P)) pool value curve. */
export function buildLvrCurve(lEffUsdc: number, steps = 49): LvrCurvePoint[] {
  const pts: LvrCurvePoint[] = [];
  const safeL = Math.max(lEffUsdc, 0);
  for (let i = 0; i < steps; i++) {
    const price = 0.02 + (0.96 * i) / Math.max(steps - 1, 1);
    const valueRatio = phi(phiInv(price));
    pts.push({
      price,
      valueRatio,
      valueUsdc: safeL * valueRatio,
    });
  }
  return pts;
}

/** Generate dynamic pm-AMM decay schedule: L_t/L_0 = sqrt(1 - t/T), E[V_t]/V_0 = 1 - t/T. */
export function buildDecayCurve(steps = 25): DecayCurvePoint[] {
  const pts: DecayCurvePoint[] = [];
  for (let i = 0; i < steps; i++) {
    const t = i / Math.max(steps - 1, 1);
    pts.push({
      timeFraction: t,
      liquidityRatio: Math.sqrt(Math.max(1 - t, 0)),
      expectedPoolFraction: Math.max(1 - t, 0),
    });
  }
  return pts;
}

export interface RebalanceLegOrder {
  legIndex: number;
  marketPda: string;
  title: string;
  direction: "usdcToYes" | "usdcToNo";
  amountUsdc: number;
  estimatedOutTokens: number;
  reserveYesUsdc: number;
  reserveNoUsdc: number;
  projectedPriceYes: number;
}

export interface CoherenceRebalancePlan {
  groupPda: string;
  initialSum: number;
  projectedSum: number;
  initialDriftPct: number;
  projectedDriftPct: number;
  orders: RebalanceLegOrder[];
}

/**
 * Compute an iterative off-chain keeper order plan that brings multi-outcome
 * sum(p_i) closer to 1.0 using exact pm-AMM invariant reserve & price updates.
 */
export function computeCoherenceRebalancePlan(
  group: GroupCoherenceSnapshot,
  marketsByPda: Map<string, MarketRiskSnapshot>,
  opts: { tolerancePct?: number; stepUsdc?: number; maxSteps?: number } = {},
): CoherenceRebalancePlan {
  const tolerancePct = opts.tolerancePct ?? 1.0;
  const stepUsdc = opts.stepUsdc ?? 5;
  const maxSteps = opts.maxSteps ?? 12;

  const inactiveSum = group.legs
    .filter((l) => !(l.isActive && l.lEffUsdc > 0.01))
    .reduce((acc, l) => acc + l.priceYes, 0);

  const simLegs = group.legs
    .filter((l) => l.isActive && l.lEffUsdc > 0.01)
    .map((l) => {
      const snap = marketsByPda.get(l.marketPda);
      let reserveYesUsdc = snap?.reserveYesUsdc ?? 0;
      let reserveNoUsdc = snap?.reserveNoUsdc ?? 0;
      if (reserveYesUsdc <= 0 && reserveNoUsdc <= 0) {
        const clamped = Math.min(0.999, Math.max(0.001, l.priceYes));
        const u = phiInv(clamped);
        reserveNoUsdc = l.lEffUsdc * (u * clamped + phi(u));
        reserveYesUsdc = reserveNoUsdc - u * l.lEffUsdc;
      }
      return {
        ...l,
        reserveYesUsdc,
        reserveNoUsdc,
        lEffUsdc: l.lEffUsdc,
        simPrice: l.priceYes,
      };
    });

  const sumPrices = () => inactiveSum + simLegs.reduce((acc, l) => acc + l.simPrice, 0);
  const initialSum = group.sumProbabilities;
  const initialDriftPct = group.driftPct;
  const orders: RebalanceLegOrder[] = [];

  if (group.resolved || simLegs.length === 0 || initialDriftPct <= tolerancePct) {
    return {
      groupPda: group.groupPda,
      initialSum,
      projectedSum: initialSum,
      initialDriftPct,
      projectedDriftPct: initialDriftPct,
      orders,
    };
  }

  for (let step = 0; step < maxSteps; step++) {
    const curSum = sumPrices();
    const curDriftPct = Math.abs(curSum - 1) * 100;
    if (curDriftPct <= tolerancePct) break;

    const buyYes = curSum < 1;
    const candidate = [...simLegs].sort((a, b) =>
      buyYes ? a.simPrice - b.simPrice : b.simPrice - a.simPrice,
    )[0];

    const direction = buyYes ? "usdcToYes" : "usdcToNo";
    const stepRes = simulateUsdcSwapStep(
      candidate.reserveYesUsdc,
      candidate.reserveNoUsdc,
      candidate.lEffUsdc,
      stepUsdc,
      direction,
    );
    const nextPrice = Math.min(0.995, Math.max(0.005, stepRes.priceAfter));
    if (Math.abs(nextPrice - candidate.simPrice) < 1e-6) break;

    candidate.reserveYesUsdc = stepRes.reserveYesUsdc;
    candidate.reserveNoUsdc = stepRes.reserveNoUsdc;
    candidate.simPrice = nextPrice;
    orders.push({
      legIndex: candidate.index,
      marketPda: candidate.marketPda,
      title: candidate.title,
      direction,
      amountUsdc: stepUsdc,
      estimatedOutTokens: stepRes.estimatedOutTokens,
      reserveYesUsdc: stepRes.reserveYesUsdc,
      reserveNoUsdc: stepRes.reserveNoUsdc,
      projectedPriceYes: nextPrice,
    });
  }

  const projectedSum = sumPrices();
  return {
    groupPda: group.groupPda,
    initialSum,
    projectedSum,
    initialDriftPct,
    projectedDriftPct: Math.abs(projectedSum - 1) * 100,
    orders,
  };
}

/** Measure multi-outcome sum(p_i) drift vs 100% and suggest a corrective trade. */
export function analyzeGroupCoherence(
  groupPda: string,
  group: GroupMarketAccount,
  marketsByPda: Map<string, MarketRiskSnapshot>,
): GroupCoherenceSnapshot {
  const legs: GroupLegDetail[] = [];
  for (let i = 0; i < group.legCount; i++) {
    const pk = group.legs[i];
    if (!pk) continue;
    const pda = pk.toBase58();
    if (pda === DEFAULT_PUBKEY_STR) continue;
    const snap = marketsByPda.get(pda);
    if (!snap) continue;
    legs.push({
      index: i,
      marketPda: pda,
      title: snap.title,
      priceYes: snap.priceYes,
      lEffUsdc: snap.lEff,
      isActive: snap.isActive,
    });
  }

  const prices = legs.map((l) => l.priceYes);
  const sum = prices.length > 0 ? sumProbabilities(prices) : 0;
  const driftPct = prices.length > 0 ? groupDriftPct(prices) : 0;

  let recommendedAction: GroupCoherenceSnapshot["recommendedAction"] = null;
  const activeLegs = legs.filter((l) => l.isActive && l.lEffUsdc > 0.01);
  if (!group.resolved && activeLegs.length > 0 && driftPct >= 0.5) {
    // If sum < 1, buy YES on the lowest-priced active leg; if sum > 1, buy NO on the highest-priced active leg.
    const buyYes = sum < 1;
    const targetLeg = [...activeLegs].sort((a, b) =>
      buyYes ? a.priceYes - b.priceYes : b.priceYes - a.priceYes,
    )[0];
    const snap = marketsByPda.get(targetLeg.marketPda);
    if (snap) {
      const direction = buyYes ? "usdcToYes" : "usdcToNo";
      const side = buyYes ? "yes" : "no";
      const suggestedBetUsdc = 5;
      const singleLegDeltaProb = expectedDriftAfterBet(
        snap.reserveYesUsdc,
        snap.reserveNoUsdc,
        snap.lEff,
        suggestedBetUsdc,
        side,
      );
      const projectedDriftPct = Math.max(
        0,
        Math.abs((sum - 1) * 100 + (buyYes ? Math.abs(singleLegDeltaProb) * 100 : -Math.abs(singleLegDeltaProb) * 100)),
      );
      recommendedAction = {
        legIndex: targetLeg.index,
        marketPda: targetLeg.marketPda,
        direction,
        suggestedBetUsdc,
        projectedDriftPct,
        reason: buyYes
          ? `Sum of YES prices is ${(sum * 100).toFixed(1)}% (<100%). Buying YES on lowest-priced leg #${targetLeg.index + 1} pushes sum toward 100%.`
          : `Sum of YES prices is ${(sum * 100).toFixed(1)}% (>100%). Buying NO on highest-priced leg #${targetLeg.index + 1} compresses excess probability.`,
      };
    }
  }

  return {
    groupPda,
    groupId: bnToNum(group.groupId),
    title: decodeMarketLabel(group.name),
    legCount: group.legCount,
    resolved: group.resolved,
    winningLeg: group.winningLeg,
    sumProbabilities: sum,
    driftPct,
    recommendedAction,
    legs,
  };
}
