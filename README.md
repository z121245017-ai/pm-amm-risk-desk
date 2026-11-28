# pm-AMM Risk Desk & Coherence Studio

- **Live Devnet App**: https://z121245017-ai.github.io/pm-amm-risk-desk/
- **Repository**: https://github.com/z121245017-ai/pm-amm-risk-desk

An interactive Solana devnet risk studio, exact-quote execution desk, and multi-outcome coherence scanner built on top of [`@pm-amm/sdk`](https://predict-pm-amm.dev/) (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`).

## What It Solves

1. **Zero-Friction Jury & Trader Onboarding**: Uses the `pm-AMM` browser burner wallet (`localStorage` + auto-faucet `POST https://pm-amm-devnet.vercel.app/api/faucet` for `1,000 mUSDC + 0.02 SOL`) so anyone can execute live devnet swaps, LP deposits/withdrawals, and market creation in one tap without installing Phantom or acquiring devnet SOL manually.
2. **Stale-Pool Slippage Prevention**: Uses `marketState()` rescaling of decayed liquidity $L_{\text{eff}} = L_0\sqrt{T - t}$ and `quoteSwap()` with the exact `2%` USDC fee split (`50%` DAO / `50%` market creator) across all 6 swap directions.
3. **Uniform LVR & Dynamic Decay Curves**: Visualizes Paradigm's pool value invariant $V(P) = L \cdot \phi(\Phi^{-1}(P))$ and dynamic liquidity schedule $L_t / L_0 = \sqrt{1 - t/T}$ alongside expected daily LVR (`expectedDailyLvr`) and LP `dC_t` residual PnL (`lpPositionPnl`).
4. **Multi-Outcome Group Coherence Arbitrage & Multi-Step Keeper Solver**: Scans live `GroupMarket` accounts for probability sum drift $|\sum p_i - 1|$, previews an interactive **Tab 3 Multi-Step Keeper Rebalance Plan** (`computeCoherenceRebalancePlan`) that evolves `(reserveYesUsdc, reserveNoUsdc)` and $P_{\text{yes}}$ along the exact pm-AMM invariant across repeated same-leg or cross-leg steps, and supports one-tap browser execution alongside a headless CLI simulator.

## Tab 3 Multi-Step Keeper Rebalance Preview & Headless CLI

- **In-Browser (`Tab 3 — Multi-Outcome Coherence`)**: Expand any active `GroupMarket` card to inspect the iterative multi-step keeper simulation (`initialDriftPct -> projectedDriftPct`, $\sum p_i$ trajectory, and step-by-step `usdcToYes` / `usdcToNo` leg orders) or execute the top corrective leg trade in one click.
- **Headless CLI Dry-Run (`scripts/coherence-keeper.mjs`)**: Filters out expired markets/groups (`endTs > 0 && endTs <= nowSecs`) by default and cross-checks each planned step against `quoteSwap()` + `minOutput()` (`1%` slippage guard, `2%` USDC protocol fee):

```bash
# Default Solana Devnet dry-run simulation (filters expired groups/legs)
node scripts/coherence-keeper.mjs --dry-run

# Custom RPC endpoint (ready for pm-amm-devnet / dedicated RPC) + custom step sizing
node scripts/coherence-keeper.mjs --rpc https://api.devnet.solana.com --step-usdc 5 --max-steps 6

# Optional historical inspection including expired devnet test groups
node scripts/coherence-keeper.mjs --include-expired
```

## Quickstart & Verification

```bash
npm install
npm test                                    # Vitest analytics, exact quote & multi-step reserve invariant checks
npx tsc --noEmit                            # Strict TypeScript verification
node scripts/coherence-keeper.mjs --dry-run # Live Solana Devnet coherence & quoteSwap report
npm run build                               # tsc --noEmit && vite build (outputs docs/)
npm run dev                                 # Local interactive studio preview
```

## License

MIT — see [LICENSE](./LICENSE).
