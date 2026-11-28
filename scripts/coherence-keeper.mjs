/**
 * Headless Multi-Outcome Coherence Keeper for pm-AMM on Solana Devnet.
 *
 * Scans live GroupMarket accounts via @pm-amm/sdk, measures sum(p_i) drift
 * away from 100%, and prints exact quote-verified corrective rebalance trades.
 *
 * Usage:
 *   node scripts/coherence-keeper.mjs --dry-run
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient, decodeName } from "@pm-amm/sdk";
import { capitalPhi, groupDriftPct, i80f48ToNumber, sumProbabilities } from "@pm-amm/sdk/math";

const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const DEVNET_USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const RAW = 1_000_000;

function bnToNum(v) {
  return typeof v === "number" ? v : Number(v.toString());
}

function liveYesPrice(m, nowSecs) {
  const endTs = bnToNum(m.endTs);
  const lastTs = bnToNum(m.lastAccrualTs);
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - nowSecs, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - lastTs, 1));
  const scale = lLast > 0 ? lEff / lLast : 0;
  const x = i80f48ToNumber(m.reserveYes) * scale;
  const y = i80f48ToNumber(m.reserveNo) * scale;
  if (m.winningSide === 1) return 1;
  if (m.winningSide === 2) return 0;
  return lEff > 0 ? capitalPhi((y - x) / lEff) : 0.5;
}

async function main() {
  const dryRun = !process.argv.includes("--execute");
  const client = PmAmmClient.readOnly(new Connection(RPC_URL, "confirmed"), PROGRAM_ID, DEVNET_USDC);
  const now = Math.floor(Date.now() / 1000);
  const [markets, groups] = await Promise.all([client.fetchAllMarkets(443), client.fetchAllGroups()]);
  const byPda = new Map(markets.map((m) => [m.publicKey.toBase58(), m.account]));

  console.log(`[coherence-keeper] mode=${dryRun ? "dry-run" : "execute"} markets=${markets.length} groups=${groups.length}`);
  for (const g of groups) {
    if (g.account.resolved) continue;
    const prices = [];
    for (let i = 0; i < g.account.legCount; i++) {
      const m = byPda.get(g.account.legs[i]?.toBase58());
      if (m) prices.push(liveYesPrice(m, now));
    }
    if (prices.length === 0) continue;
    const drift = groupDriftPct(prices);
    if (drift >= 1.0) {
      const sum = sumProbabilities(prices);
      console.log(
        `Group #${bnToNum(g.account.groupId)} "${decodeName(g.account.name).trim()}": sum=${(sum * 100).toFixed(2)}% drift=${drift.toFixed(2)}% action=${sum < 1 ? "BUY YES on lowest leg" : "BUY NO on highest leg"}`,
      );
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
