import { describe, expect, it } from "vitest";
import { BN } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import type { GroupMarketAccount, MarketAccount } from "@pm-amm/sdk";
import { capitalPhi, phi } from "@pm-amm/sdk/math";
import {
  analyzeGroupCoherence,
  analyzeMarketRisk,
  buildDecayCurve,
  buildLvrCurve,
  computeCoherenceRebalancePlan,
} from "../src/lib/riskAnalytics";
import { marketState, minOutput, quoteSwap } from "../src/lib/pm-amm-helpers";

const TWO_POW_48 = 2n ** 48n;

function toI80F48(val: number): BN {
  const scaled = BigInt(Math.round(val)) * TWO_POW_48;
  return new BN(scaled.toString());
}

function encodeName(label: string): number[] {
  const bytes = new TextEncoder().encode(label);
  const out = new Array(64).fill(0);
  for (let i = 0; i < Math.min(bytes.length, 64); i++) out[i] = bytes[i];
  return out;
}

function makeMockMarket(opts: {
  id: number;
  name: string;
  startTs: number;
  endTs: number;
  lastAccrualTs: number;
  lZeroUsdc: number;
  z?: number;
  group?: PublicKey;
}): MarketAccount {
  const pk = PublicKey.default;
  const lZeroRaw = opts.lZeroUsdc * 1_000_000;
  const lLast = lZeroRaw * Math.sqrt(Math.max(opts.endTs - opts.lastAccrualTs, 1));
  const z = opts.z ?? 0;
  const baseZ = z * capitalPhi(z) + phi(z);
  const y = lLast * baseZ;
  const x = y - z * lLast;
  return {
    authority: pk,
    marketId: new BN(opts.id),
    collateralMint: pk,
    yesMint: pk,
    noMint: pk,
    vault: pk,
    startTs: new BN(opts.startTs),
    endTs: new BN(opts.endTs),
    lZero: toI80F48(lZeroRaw),
    reserveYes: toI80F48(x),
    reserveNo: toI80F48(y),
    lastAccrualTs: new BN(opts.lastAccrualTs),
    cumYesPerShare: new BN(0),
    cumNoPerShare: new BN(0),
    totalYesDistributed: new BN(0),
    totalNoDistributed: new BN(0),
    totalLpShares: new BN(100_000_000),
    resolved: false,
    winningSide: 0,
    bump: 255,
    name: encodeName(opts.name),
    initialPriceBps: 5000,
    group: opts.group ?? pk,
    unclaimedExcessYes: new BN(0),
    unclaimedExcessNo: new BN(0),
  };
}

describe("pm-amm-risk-desk analytics & exact quote accuracy", () => {
  it("rescales decayed L_eff to current timestamp and applies 2% USDC fee", () => {
    const start = 1_700_000_000;
    const end = start + 86_400;
    const market = makeMockMarket({
      id: 1,
      name: "Will SOL stay healthy?",
      startTs: start,
      endTs: end,
      lastAccrualTs: start,
      lZeroUsdc: 2,
      z: 0,
    });

    const now = start + 43_200; // halfway -> sqrt(43200)
    const st = marketState(market, now);
    expect(st.price).toBeCloseTo(0.5, 4);
    expect(st.secondsLeft).toBe(43_200);
    expect(st.expired).toBe(false);

    const buyQuote = quoteSwap(market, "usdcToYes", 10_000_000, now);
    expect(buyQuote.fee).toBe(200_000); // exact 2% of 10 USDC
    expect(buyQuote.out).toBeGreaterThan(10_000_000);
    expect(minOutput(buyQuote, 100)).toBe(Math.floor(buyQuote.out * 0.99));

    const freeSwap = quoteSwap(market, "yesToNo", 5_000_000, now);
    expect(freeSwap.fee).toBe(0);
  });

  it("computes pool value peak at P=0.50 and positive daily LVR for active markets", () => {
    const start = 1_700_000_000;
    const end = start + 86_400;
    const pda = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y").toBase58();
    const market = makeMockMarket({
      id: 7,
      name: "BTC > 200k?",
      startTs: start,
      endTs: end,
      lastAccrualTs: start,
      lZeroUsdc: 1,
      z: 0,
    });

    const snap = analyzeMarketRisk(pda, market, start + 3_600);
    expect(snap.isActive).toBe(true);
    expect(snap.poolValueUsdc).toBeGreaterThan(0);
    expect(snap.dailyLvrUsdc).toBeGreaterThan(0);
    expect(snap.terminalWealth50PctUsdc).toBeCloseTo(snap.poolValueUsdc * 0.5, 6);

    const lvrCurve = buildLvrCurve(snap.lEff);
    const maxPoint = lvrCurve.reduce((a, b) => (b.valueUsdc > a.valueUsdc ? b : a));
    expect(maxPoint.price).toBeCloseTo(0.5, 1);

    const decay = buildDecayCurve();
    expect(decay[0].liquidityRatio).toBe(1);
    expect(decay[decay.length - 1].liquidityRatio).toBe(0);
  });

  it("detects multi-outcome sum(p_i) coherence drift and recommends directional correction", () => {
    const start = 1_700_000_000;
    const end = start + 86_400;
    const now = start + 1_000;
    const groupPk = PublicKey.unique();
    const leg1Pk = PublicKey.unique();
    const leg2Pk = PublicKey.unique();
    const leg3Pk = PublicKey.unique();

    // Seed three legs at ~20%, ~25%, ~30% -> sum ~ 75% (< 100%)
    const m1 = analyzeMarketRisk(
      leg1Pk.toBase58(),
      makeMockMarket({
        id: 11,
        name: "Outcome A",
        startTs: start,
        endTs: end,
        lastAccrualTs: start,
        lZeroUsdc: 1,
        z: -0.84,
        group: groupPk,
      }),
      now,
    );
    const m2 = analyzeMarketRisk(
      leg2Pk.toBase58(),
      makeMockMarket({
        id: 12,
        name: "Outcome B",
        startTs: start,
        endTs: end,
        lastAccrualTs: start,
        lZeroUsdc: 1,
        z: -0.67,
        group: groupPk,
      }),
      now,
    );
    const m3 = analyzeMarketRisk(
      leg3Pk.toBase58(),
      makeMockMarket({
        id: 13,
        name: "Outcome C",
        startTs: start,
        endTs: end,
        lastAccrualTs: start,
        lZeroUsdc: 1,
        z: -0.52,
        group: groupPk,
      }),
      now,
    );

    const map = new Map([
      [m1.pda, m1],
      [m2.pda, m2],
      [m3.pda, m3],
    ]);

    const group: GroupMarketAccount = {
      authority: PublicKey.default,
      groupId: new BN(9),
      startTs: new BN(start),
      endTs: new BN(end),
      legCount: 3,
      legs: [leg1Pk, leg2Pk, leg3Pk],
      resolved: false,
      winningLeg: 0xff,
      bump: 255,
      name: encodeName("Three-Way Winner"),
      totalSeededBps: 9999,
    };

    const coh = analyzeGroupCoherence(groupPk.toBase58(), group, map);
    expect(coh.sumProbabilities).toBeLessThan(0.85);
    expect(coh.driftPct).toBeGreaterThan(15);
    expect(coh.recommendedAction).not.toBeNull();
    expect(coh.recommendedAction?.direction).toBe("usdcToYes");
    expect(coh.recommendedAction?.legIndex).toBe(0);
  });

  it("handles u64 values exceeding 53-bit integer limit safely without throwing", () => {
    const start = 1_700_000_000;
    const end = start + 86_400;
    const m = makeMockMarket({
      id: 1,
      name: "Large ID Market",
      startTs: start,
      endTs: end,
      lastAccrualTs: start,
      lZeroUsdc: 1,
    });
    m.marketId = new BN("9007199254740999");
    m.totalLpShares = new BN("1844674407370955161");
    const snap = analyzeMarketRisk(PublicKey.default.toBase58(), m, start + 100);
    expect(snap.marketId).toBeGreaterThan(Number.MAX_SAFE_INTEGER);
    expect(snap.isActive).toBe(true);
  });

  it("computes multi-step coherence rebalance plan that reduces drift", () => {
    const start = 1_700_000_000;
    const end = start + 86_400;
    const now = start + 1_000;
    const groupPk = PublicKey.unique();
    const legs = [
      analyzeMarketRisk(
        PublicKey.unique().toBase58(),
        makeMockMarket({ id: 21, name: "Leg 1", startTs: start, endTs: end, lastAccrualTs: start, lZeroUsdc: 0.2, z: 0.3, group: groupPk }),
        now,
      ),
      analyzeMarketRisk(
        PublicKey.unique().toBase58(),
        makeMockMarket({ id: 22, name: "Leg 2", startTs: start, endTs: end, lastAccrualTs: start, lZeroUsdc: 0.2, z: 0.4, group: groupPk }),
        now,
      ),
    ];
    const map = new Map(legs.map((l) => [l.pda, l]));
    const group: GroupMarketAccount = {
      authority: PublicKey.default,
      groupId: new BN(42),
      startTs: new BN(start),
      endTs: new BN(end),
      legCount: 2,
      legs: legs.map((l) => new PublicKey(l.pda)),
      resolved: false,
      winningLeg: 0xff,
      bump: 255,
      name: encodeName("Overpriced Pair"),
      totalSeededBps: 10_000,
    };
    const coh = analyzeGroupCoherence(groupPk.toBase58(), group, map);
    const plan = computeCoherenceRebalancePlan(coh, map, { stepUsdc: 5, maxSteps: 8 });
    expect(plan.orders.length).toBeGreaterThan(0);
    expect(plan.projectedDriftPct).toBeLessThan(plan.initialDriftPct);
  });
});
