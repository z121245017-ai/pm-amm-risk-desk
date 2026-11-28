# pm-AMM Risk Desk & Coherence Studio

- **Live Devnet App**: https://z121245017-ai.github.io/pm-amm-risk-desk/
- **Repository**: https://github.com/z121245017-ai/pm-amm-risk-desk

An interactive Solana devnet risk studio, exact-quote execution desk, and multi-outcome coherence scanner built on top of [`@pm-amm/sdk`](https://predict-pm-amm.dev/) (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`).

## What It Solves

1. **Zero-Friction Jury & Trader Onboarding**: Uses the `pm-AMM` browser burner wallet (`localStorage` + auto-faucet `POST https://pm-amm-devnet.vercel.app/api/faucet` for `1,000 mUSDC + 0.02 SOL`) so anyone can execute live devnet swaps, LP deposits/withdrawals, and market creation in one tap without installing Phantom or acquiring devnet SOL manually.
2. **Stale-Pool Slippage Prevention**: Uses `marketState()` rescaling of decayed liquidity $L_{\text{eff}} = L_0\sqrt{T - t}$ and `quoteSwap()` with the exact `2%` USDC fee split (`50%` DAO / `50%` market creator) across all 6 swap directions.
3. **Uniform LVR & Dynamic Decay Curves**: Visualizes Paradigm's pool value invariant $V(P) = L \cdot \phi(\Phi^{-1}(P))$ and dynamic liquidity schedule $L_t / L_0 = \sqrt{1 - t/T}$ alongside expected daily LVR (`expectedDailyLvr`) and LP `dC_t` residual PnL (`lpPositionPnl`).
4. **Multi-Outcome Group Coherence Arbitrage**: Scans live `GroupMarket` accounts for probability sum drift $|\sum p_i - 1|$ and suggests directional corrective trades (`usdcToYes` / `usdcToNo`) with one-tap execution.

## Quickstart & Verification

```bash
npm install
npm test        # Vitest analytics & quote accuracy checks
npm run build   # tsc --noEmit && vite build
npm run dev     # local preview
```

## License

MIT — see [LICENSE](./LICENSE).
