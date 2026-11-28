/**
 * Headless Multi-Outcome Coherence Keeper (Dry-Run Simulation) for pm-AMM on Solana.
 *
 * Scans live GroupMarket accounts via @pm-amm/sdk, filters out expired legs/groups
 * by default (`endTs > 0 && endTs <= nowSecs`), runs `computeCoherenceRebalancePlan()`,
 * and cross-verifies every actionable leg swap with `quoteSwap()` + `minOutput()`.
 *
 * Usage:
 *   node scripts/coherence-keeper.mjs
 *   node scripts/coherence-keeper.mjs --dry-run --rpc https://api.devnet.solana.com
 *   node scripts/coherence-keeper.mjs --include-expired --step-usdc 10 --max-steps 6
 */
if (
  (process.env.HTTPS_PROXY ||
    process.env.HTTP_PROXY ||
    process.env.https_proxy ||
    process.env.http_proxy) &&
  !process.env.NODE_USE_ENV_PROXY
) {
  const { spawnSync } = await import("node:child_process");
  const res = spawnSync(process.execPath, process.execArgv.concat(process.argv.slice(1)), {
    stdio: "inherit",
    env: { ...process.env, NODE_USE_ENV_PROXY: "1" },
  });
  process.exit(res.status ?? 1);
}

import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient } from "@pm-amm/sdk";
import {
  analyzeGroupCoherence,
  analyzeMarketRisk,
  computeCoherenceRebalancePlan,
} from "../src/lib/riskAnalytics.ts";
import { minOutput, quoteSwap } from "../src/lib/pm-amm-helpers.ts";

const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const DEVNET_USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const DEFAULT_RPC_URL = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const RAW_USDC = 1_000_000;

function bnToNum(v) {
  return typeof v === "number" ? v : Number(v.toString());
}

function parseCliArgs(argv) {
  let rpcUrl = DEFAULT_RPC_URL;
  let includeExpired = false;
  let stepUsdc = 5;
  let maxSteps = 6;
  let tolerancePct = 1.0;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(
        [
          "Usage: node scripts/coherence-keeper.mjs [options]",
          "",
          "Options:",
          "  --dry-run                Run read-only multi-step rebalance simulation (default)",
          "  --rpc <url>              Solana RPC URL (default: SOLANA_RPC_URL or https://api.devnet.solana.com)",
          "  --include-expired        Include expired markets/groups (endTs <= nowSecs) for historical inspection",
          "  --step-usdc <amount>     USDC notional per keeper rebalance step (default: 5)",
          "  --max-steps <count>      Maximum rebalance steps per group (default: 6)",
          "  --tolerance-pct <pct>    Target |sum(p_i) - 100%| drift tolerance (default: 1.0)",
        ].join("\n"),
      );
      process.exit(0);
    } else if (arg === "--dry-run") {
      // Explicit simulation flag (default behavior)
    } else if (arg === "--execute") {
      console.error(
        "[coherence-keeper] Headless keeper runs strictly in read-only --dry-run simulation mode (no signer loaded). Execute trades interactively in the Risk Desk UI.",
      );
      process.exit(1);
    } else if (arg === "--include-expired") {
      includeExpired = true;
    } else if (arg === "--rpc" && argv[i + 1]) {
      rpcUrl = argv[++i];
    } else if (arg.startsWith("--rpc=")) {
      rpcUrl = arg.slice("--rpc=".length);
    } else if (arg === "--step-usdc" && argv[i + 1]) {
      stepUsdc = Number(argv[++i]);
    } else if (arg.startsWith("--step-usdc=")) {
      stepUsdc = Number(arg.slice("--step-usdc=".length));
    } else if (arg === "--max-steps" && argv[i + 1]) {
      maxSteps = Math.floor(Number(argv[++i]));
    } else if (arg.startsWith("--max-steps=")) {
      maxSteps = Math.floor(Number(arg.slice("--max-steps=".length)));
    } else if (arg === "--tolerance-pct" && argv[i + 1]) {
      tolerancePct = Number(argv[++i]);
    } else if (arg.startsWith("--tolerance-pct=")) {
      tolerancePct = Number(arg.slice("--tolerance-pct=".length));
    }
  }

  return { rpcUrl, includeExpired, stepUsdc, maxSteps, tolerancePct };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const client = PmAmmClient.readOnly(
    new Connection(opts.rpcUrl, "confirmed"),
    PROGRAM_ID,
    DEVNET_USDC,
  );
  const now = Math.floor(Date.now() / 1000);
  const [markets, groups] = await Promise.all([
    client.fetchAllMarkets(443),
    client.fetchAllGroups(),
  ]);

  const rawByPda = new Map();
  const snapByPda = new Map();
  let expiredMarketsFiltered = 0;

  for (const m of markets) {
    const pda = m.publicKey.toBase58();
    const endTs = bnToNum(m.account.endTs);
    const isExpired = endTs > 0 && endTs <= now;
    if (!opts.includeExpired && isExpired) {
      expiredMarketsFiltered++;
      continue;
    }
    rawByPda.set(pda, m.account);
    snapByPda.set(pda, analyzeMarketRisk(pda, m.account, now));
  }

  let expiredGroupsFiltered = 0;
  let resolvedGroupsSkipped = 0;
  let coherentGroupsCount = 0;
  let actionableGroupsCount = 0;

  console.log(
    `[coherence-keeper] mode=dry-run-simulation rpc=${opts.rpcUrl} includeExpired=${opts.includeExpired}`,
  );
  console.log(
    `[coherence-keeper] fetched markets=${markets.length} (expiredFiltered=${expiredMarketsFiltered}) groups=${groups.length}`,
  );

  for (const g of groups) {
    if (g.account.resolved) {
      resolvedGroupsSkipped++;
      continue;
    }

    const groupEndTs = bnToNum(g.account.endTs);
    const groupExpiredByClock = groupEndTs > 0 && groupEndTs <= now;

    let totalReferencedLegs = 0;
    let expiredLegCount = 0;
    for (let i = 0; i < g.account.legCount; i++) {
      const legPk = g.account.legs[i];
      if (!legPk) continue;
      const legPda = legPk.toBase58();
      if (legPda === "11111111111111111111111111111111") continue;
      totalReferencedLegs++;
      if (!snapByPda.has(legPda)) {
        expiredLegCount++;
      }
    }

    if (!opts.includeExpired && (groupExpiredByClock || totalReferencedLegs === 0 || expiredLegCount > 0)) {
      expiredGroupsFiltered++;
      continue;
    }

    const groupPda = g.publicKey.toBase58();
    const coh = analyzeGroupCoherence(groupPda, g.account, snapByPda);
    if (coh.legs.length === 0) continue;

    if (coh.driftPct < opts.tolerancePct) {
      coherentGroupsCount++;
      continue;
    }

    actionableGroupsCount++;
    const plan = computeCoherenceRebalancePlan(coh, snapByPda, {
      tolerancePct: opts.tolerancePct,
      stepUsdc: opts.stepUsdc,
      maxSteps: opts.maxSteps,
    });

    console.log(
      `\nGroup #${coh.groupId} "${coh.title}" (${groupPda}) | legs=${coh.legs.length} | sum=${(coh.sumProbabilities * 100).toFixed(2)}% -> ${(plan.projectedSum * 100).toFixed(2)}% | drift=${plan.initialDriftPct.toFixed(2)}% -> ${plan.projectedDriftPct.toFixed(2)}%`,
    );

    if (plan.orders.length === 0) {
      console.log(
        "  [no-executable-orders] All legs are either expired, resolved, or below minimum effective liquidity.",
      );
      continue;
    }

    // Track cumulative per-leg notional so multi-step same-leg quotes reflect exact marginal output on-chain
    const cumRawByLeg = new Map();
    for (let idx = 0; idx < plan.orders.length; idx++) {
      const order = plan.orders[idx];
      const rawMarket = rawByPda.get(order.marketPda);
      const snap = snapByPda.get(order.marketPda);
      const stepRaw = Math.round(order.amountUsdc * RAW_USDC);

      if (rawMarket && snap && !snap.isExpired && !snap.isResolved) {
        const prevState = cumRawByLeg.get(order.marketPda) ?? { cumInRaw: 0, cumOutRaw: 0, cumFeeRaw: 0 };
        const nextCumInRaw = prevState.cumInRaw + stepRaw;
        const cumQuote = quoteSwap(rawMarket, order.direction, nextCumInRaw, now);
        const marginalOutRaw = Math.max(0, cumQuote.out - prevState.cumOutRaw);
        const marginalFeeRaw = Math.max(0, cumQuote.fee - prevState.cumFeeRaw);
        const minOutRaw = minOutput({ out: marginalOutRaw, fee: marginalFeeRaw, avgPrice: 0 }, 100);
        cumRawByLeg.set(order.marketPda, {
          cumInRaw: nextCumInRaw,
          cumOutRaw: cumQuote.out,
          cumFeeRaw: cumQuote.fee,
        });

        const tokenLabel = order.direction === "usdcToYes" ? "YES" : "NO";
        console.log(
          `  Step ${idx + 1}: ${order.direction} $${order.amountUsdc.toFixed(2)} on Leg #${order.legIndex + 1} "${order.title}" (${order.marketPda.slice(0, 8)}…) | quoteSwap=${(marginalOutRaw / RAW_USDC).toFixed(4)} ${tokenLabel} (minOut@1%=${(minOutRaw / RAW_USDC).toFixed(4)}, fee=$${(marginalFeeRaw / RAW_USDC).toFixed(2)}) | postReserves=(YES ${order.reserveYesUsdc.toFixed(2)}, NO ${order.reserveNoUsdc.toFixed(2)}) -> p_yes=${(order.projectedPriceYes * 100).toFixed(2)}%`,
        );
      } else {
        console.log(
          `  Step ${idx + 1}: ${order.direction} $${order.amountUsdc.toFixed(2)} on Leg #${order.legIndex + 1} "${order.title}" [historical/expired leg — on-chain quoteSwap skipped]`,
        );
      }
    }
  }

  console.log(
    `\n[coherence-keeper] summary: actionable=${actionableGroupsCount} coherentWithinTolerance=${coherentGroupsCount} expiredGroupsFiltered=${expiredGroupsFiltered} resolvedSkipped=${resolvedGroupsSkipped}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
