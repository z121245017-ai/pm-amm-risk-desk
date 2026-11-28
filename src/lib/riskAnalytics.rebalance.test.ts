import { describe, expect, it } from "vitest";
import { BN } from "@anchor-lang/core";
import { PublicKey } from "@solana/web3.js";
import type { GroupMarketAccount, MarketAccount } from "@pm-amm/sdk";
import { capitalPhi, phi, priceFromReserves } from "@pm-amm/sdk/math";
import {
  analyzeGroupCoherence,
  analyzeMarketRisk,
  computeCoherenceRebalancePlan,
} from "./riskAnalytics";
import { quoteSwap } from "./pm-amm-helpers";

const TWO_POW_48 = 2n ** 48n;

function toI80F48(val: number): BN {
  return new BN((BigInt(Math.round(val)) * TWO_POW_48).toString());
}

function encodeName(label: string): number[] {
  const bytes = new TextEncoder().encode(label);
  const out = new Array(64).fill(0);
  for (let i = 0; i < Math.min(bytes.length, 64); i++) out[i] = bytes[i];
  return out;
}

function buildLegMarket(opts: {
  id: number;
  name: string;
  startTs: number;
  endTs: number;
  lZeroUsdc: number;
  z: number;
  group: PublicKey;
}): MarketAccount {
  const pk = PublicKey.default;
  const lZeroRaw = opts.lZeroUsdc * 1_000_000;
  const lEffRaw = lZeroRaw * Math.sqrt(Math.max(opts.endTs - opts.startTs, 1));
  const baseZ = opts.z * capitalPhi(opts.z) + phi(opts.z);
  const y = lEffRaw * baseZ;
  const x = y - opts.z * lEffRaw;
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
    lastAccrualTs: new BN(opts.startTs),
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
    group: opts.group,
    unclaimedExcessYes: new BN(0),
    unclaimedExcessNo: new BN(0),
  };
}

describe("computeCoherenceRebalancePlan multi-step same-leg invariant consistency", () => {
  it("updates (reserveYesUsdc, reserveNoUsdc) along the pm-AMM curve across repeated steps on the same leg", () => {
    const start = 1_700_000_000;
    const end = start + 10_000; // sqrt(10_000) = 100 -> lEffUsdc = 100 * lZeroUsdc
    const now = start;
    const groupPk = PublicKey.unique();
    const leg1Pk = PublicKey.unique();
    const leg2Pk = PublicKey.unique();

    // Leg 1 is heavily underpriced (z = -1.2 -> ~11.5%), Leg 2 is at ~55% (z = +0.13) -> sum ~ 66.5% (< 100%).
    // Every $5 usdcToYes step must target Leg 1 consecutively while Leg 1 remains < Leg 2.
    const rawLeg1 = buildLegMarket({
      id: 101,
      name: "Underpriced Dominant Target",
      startTs: start,
      endTs: end,
      lZeroUsdc: 0.5, // lEffUsdc = 50 USDC
      z: -1.2,
      group: groupPk,
    });
    const rawLeg2 = buildLegMarket({
      id: 102,
      name: "Anchor Leg",
      startTs: start,
      endTs: end,
      lZeroUsdc: 0.5,
      z: 0.13,
      group: groupPk,
    });

    const snap1 = analyzeMarketRisk(leg1Pk.toBase58(), rawLeg1, now);
    const snap2 = analyzeMarketRisk(leg2Pk.toBase58(), rawLeg2, now);
    const map = new Map([
      [snap1.pda, snap1],
      [snap2.pda, snap2],
    ]);

    const group: GroupMarketAccount = {
      authority: PublicKey.default,
      groupId: new BN(77),
      startTs: new BN(start),
      endTs: new BN(end),
      legCount: 2,
      legs: [leg1Pk, leg2Pk],
      resolved: false,
      winningLeg: 0xff,
      bump: 255,
      name: encodeName("Same-Leg Multi-Step Proof"),
      totalSeededBps: 10_000,
    };

    const coh = analyzeGroupCoherence(groupPk.toBase58(), group, map);
    const multiStepPlan = computeCoherenceRebalancePlan(coh, map, {
      stepUsdc: 5,
      maxSteps: 3,
      tolerancePct: 0.5,
    });

    expect(multiStepPlan.orders.length).toBe(3);
    for (const order of multiStepPlan.orders) {
      expect(order.marketPda).toBe(snap1.pda);
      expect(order.direction).toBe("usdcToYes");
      // Reserve-price self-consistency on the pm-AMM invariant at every intermediate step
      const impliedPrice = priceFromReserves(
        order.reserveYesUsdc,
        order.reserveNoUsdc,
        snap1.lEff,
      );
      expect(order.projectedPriceYes).toBeCloseTo(impliedPrice, 6);
    }

    // Reserves strictly evolve on each step: buying YES increases reserveNo and decreases reserveYes
    expect(multiStepPlan.orders[0].reserveNoUsdc).toBeGreaterThan(snap1.reserveNoUsdc);
    expect(multiStepPlan.orders[1].reserveNoUsdc).toBeGreaterThan(multiStepPlan.orders[0].reserveNoUsdc);
    expect(multiStepPlan.orders[2].reserveNoUsdc).toBeGreaterThan(multiStepPlan.orders[1].reserveNoUsdc);

    expect(multiStepPlan.orders[0].reserveYesUsdc).toBeLessThan(snap1.reserveYesUsdc);
    expect(multiStepPlan.orders[1].reserveYesUsdc).toBeLessThan(multiStepPlan.orders[0].reserveYesUsdc);
    expect(multiStepPlan.orders[2].reserveYesUsdc).toBeLessThan(multiStepPlan.orders[1].reserveYesUsdc);

    // Path independence: 3 sequential $5 steps on Leg 1 must match 1 single $15 step on Leg 1
    // AND match on-chain quoteSwap(rawLeg1, "usdcToYes", 15_000_000) within 1-lamport rounding!
    const singleLumpPlan = computeCoherenceRebalancePlan(coh, map, {
      stepUsdc: 15,
      maxSteps: 1,
      tolerancePct: 0.5,
    });
    const finalMulti = multiStepPlan.orders[2];
    const singleOrder = singleLumpPlan.orders[0];

    expect(finalMulti.reserveYesUsdc).toBeCloseTo(singleOrder.reserveYesUsdc, 8);
    expect(finalMulti.reserveNoUsdc).toBeCloseTo(singleOrder.reserveNoUsdc, 8);
    expect(finalMulti.projectedPriceYes).toBeCloseTo(singleOrder.projectedPriceYes, 8);

    const sumStepOut = multiStepPlan.orders.reduce((acc, o) => acc + o.estimatedOutTokens, 0);
    const exactChainQuote = quoteSwap(rawLeg1, "usdcToYes", 15_000_000, now);
    expect(sumStepOut).toBeCloseTo(exactChainQuote.out / 1_000_000, 5);
  });

  it("evolves reserves symmetrically for multi-step usdcToNo compression on an overpriced leg", () => {
    const start = 1_700_000_000;
    const end = start + 10_000;
    const now = start;
    const groupPk = PublicKey.unique();
    const leg1Pk = PublicKey.unique();
    const leg2Pk = PublicKey.unique();

    // Leg 1 is heavily overpriced (~88.5%, z = +1.2), Leg 2 is ~45% (z = -0.13) -> sum ~ 133.5% (> 100%).
    const rawLeg1 = buildLegMarket({
      id: 201,
      name: "Overpriced Leg",
      startTs: start,
      endTs: end,
      lZeroUsdc: 0.5,
      z: 1.2,
      group: groupPk,
    });
    const rawLeg2 = buildLegMarket({
      id: 202,
      name: "Secondary Leg",
      startTs: start,
      endTs: end,
      lZeroUsdc: 0.5,
      z: -0.13,
      group: groupPk,
    });

    const snap1 = analyzeMarketRisk(leg1Pk.toBase58(), rawLeg1, now);
    const snap2 = analyzeMarketRisk(leg2Pk.toBase58(), rawLeg2, now);
    const map = new Map([
      [snap1.pda, snap1],
      [snap2.pda, snap2],
    ]);

    const group: GroupMarketAccount = {
      authority: PublicKey.default,
      groupId: new BN(88),
      startTs: new BN(start),
      endTs: new BN(end),
      legCount: 2,
      legs: [leg1Pk, leg2Pk],
      resolved: false,
      winningLeg: 0xff,
      bump: 255,
      name: encodeName("Overpriced Same-Leg Compression"),
      totalSeededBps: 10_000,
    };

    const coh = analyzeGroupCoherence(groupPk.toBase58(), group, map);
    const plan = computeCoherenceRebalancePlan(coh, map, {
      stepUsdc: 5,
      maxSteps: 2,
      tolerancePct: 0.5,
    });

    expect(plan.orders.length).toBe(2);
    expect(plan.orders[0].direction).toBe("usdcToNo");
    expect(plan.orders[1].direction).toBe("usdcToNo");
    expect(plan.orders[0].marketPda).toBe(snap1.pda);
    expect(plan.orders[1].marketPda).toBe(snap1.pda);

    // Buying NO increases reserveYes and reduces reserveNo, monotonically lowering YES price
    expect(plan.orders[1].reserveYesUsdc).toBeGreaterThan(plan.orders[0].reserveYesUsdc);
    expect(plan.orders[1].reserveNoUsdc).toBeLessThan(plan.orders[0].reserveNoUsdc);
    expect(plan.orders[1].projectedPriceYes).toBeLessThan(plan.orders[0].projectedPriceYes);

    const exactQuote = quoteSwap(rawLeg1, "usdcToNo", 10_000_000, now);
    const totalNoTokens = plan.orders[0].estimatedOutTokens + plan.orders[1].estimatedOutTokens;
    expect(totalNoTokens).toBeCloseTo(exactQuote.out / 1_000_000, 5);
  });
});
