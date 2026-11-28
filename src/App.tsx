import { useCallback, useEffect, useMemo, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import {
  formatTimeRemaining,
  lpPositionPnl,
  simulateLpDeposit,
} from "@pm-amm/sdk/math";
import {
  mapAnchorError,
  solscanAccountUrl,
  solscanTxUrl,
  type LpPositionAccount,
  type SwapDirection,
} from "@pm-amm/sdk";
import { LvrCurveChart } from "./components/LvrCurveChart";
import { minOutput, quoteSwap, type SwapQuote } from "./lib/pm-amm-helpers";
import {
  analyzeGroupCoherence,
  analyzeMarketRisk,
  buildDecayCurve,
  buildLvrCurve,
  computeCoherenceRebalancePlan,
  type GroupCoherenceSnapshot,
  type MarketRiskSnapshot,
} from "./lib/riskAnalytics";
import { DEVNET, fundBurner } from "./lib/burner";
import { useBurnerWallet } from "./lib/useBurnerWallet";

const DIRECTIONS: { value: SwapDirection; label: string }[] = [
  { value: "usdcToYes", label: "mUSDC -> YES (2% fee)" },
  { value: "usdcToNo", label: "mUSDC -> NO (2% fee)" },
  { value: "yesToUsdc", label: "YES -> mUSDC (2% fee)" },
  { value: "noToUsdc", label: "NO -> mUSDC (2% fee)" },
  { value: "yesToNo", label: "YES -> NO (0% fee)" },
  { value: "noToYes", label: "NO -> YES (0% fee)" },
];

type TabKey = "markets" | "lvr" | "groups";

interface TxLogItem {
  ts: string;
  label: string;
  sig: string;
}

const RAW_USDC = 1_000_000;
const bnToNum = (v: { toString(): string } | number | bigint): number =>
  typeof v === "number" ? v : Number(v.toString());

function formatErr(err: unknown): string {
  const mapped = mapAnchorError(err);
  if (mapped) return `[${mapped.code}] ${mapped.name}: ${mapped.msg ?? ""}`;
  return err instanceof Error ? err.message : String(err);
}

export default function App() {
  const {
    publicKey,
    client,
    connection,
    balances,
    status,
    error: walletError,
    refresh: refreshWallet,
    exportKey,
    importKey,
    reset,
  } = useBurnerWallet({ storageKey: "pm-amm-risk-desk-burner-v1" });

  const [tab, setTab] = useState<TabKey>("markets");
  const [markets, setMarkets] = useState<MarketRiskSnapshot[]>([]);
  const [groups, setGroups] = useState<GroupCoherenceSnapshot[]>([]);
  const [loadingChain, setLoadingChain] = useState(false);
  const [chainError, setChainError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [activeOnly, setActiveOnly] = useState(true);
  const [selectedPda, setSelectedPda] = useState<string | null>(null);

  // Trade & LP state
  const [direction, setDirection] = useState<SwapDirection>("usdcToYes");
  const [amountInput, setAmountInput] = useState("5");
  const [lpDepositInput, setLpDepositInput] = useState("10");
  const [lpPos, setLpPos] = useState<LpPositionAccount | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [txLogs, setTxLogs] = useState<TxLogItem[]>([]);
  const [importPromptOpen, setImportPromptOpen] = useState(false);
  const [importValue, setImportValue] = useState("");
  const [expandedGroupPda, setExpandedGroupPda] = useState<string | null>(null);

  // Create market quick modal state
  const [newName, setNewName] = useState("Will SOL stay above $150 this week?");
  const [newDeposit, setNewDeposit] = useState("25");
  const [newSeedBps, setNewSeedBps] = useState("5000");

  const addTxLog = useCallback((label: string, sig: string) => {
    setTxLogs((prev) => [{ ts: new Date().toLocaleTimeString(), label, sig }, ...prev.slice(0, 14)]);
  }, []);

  const loadOnChainData = useCallback(async () => {
    if (!client) return;
    setLoadingChain(true);
    setChainError(null);
    try {
      const now = Math.floor(Date.now() / 1000);
      const [rawMarkets, rawGroups] = await Promise.all([
        client.fetchAllMarkets(443),
        client.fetchAllGroups().catch(() => []),
      ]);
      const snaps: MarketRiskSnapshot[] = [];
      for (const row of rawMarkets) {
        try {
          const snap = analyzeMarketRisk(row.publicKey.toBase58(), row.account, now);
          if (Number.isFinite(snap.marketId) && Number.isFinite(snap.priceYes)) {
            snaps.push(snap);
          }
        } catch {
          // Skip malformed legacy/test devnet accounts rather than failing the whole scan.
        }
      }
      snaps.sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return b.poolValueUsdc - a.poolValueUsdc || b.marketId - a.marketId;
      });

      const byPda = new Map(snaps.map((s) => [s.pda, s]));
      const groupSnaps: GroupCoherenceSnapshot[] = [];
      for (const g of rawGroups) {
        try {
          groupSnaps.push(analyzeGroupCoherence(g.publicKey.toBase58(), g.account, byPda));
        } catch {
          // Skip malformed group accounts safely.
        }
      }
      groupSnaps.sort((a, b) => b.driftPct - a.driftPct);

      setMarkets(snaps);
      setGroups(groupSnaps);
      setSelectedPda((prev) =>
        prev && byPda.has(prev) ? prev : snaps.find((s) => s.isActive)?.pda ?? snaps[0]?.pda ?? null,
      );
    } catch (err) {
      setChainError(formatErr(err));
    } finally {
      setLoadingChain(false);
    }
  }, [client]);

  useEffect(() => {
    if (client) void loadOnChainData();
  }, [client, loadOnChainData]);

  const marketsByPda = useMemo(
    () => new Map(markets.map((m) => [m.pda, m])),
    [markets],
  );
  const selectedMarket = useMemo(
    () => marketsByPda.get(selectedPda ?? "") ?? null,
    [marketsByPda, selectedPda],
  );

  // Load selected market's LP position for burner
  useEffect(() => {
    if (!client || !publicKey || !selectedMarket) {
      setLpPos(null);
      return;
    }
    let cancelled = false;
    client
      .fetchLpPosition(new PublicKey(selectedMarket.pda), publicKey)
      .then((pos) => {
        if (!cancelled) setLpPos(pos);
      })
      .catch(() => {
        if (!cancelled) setLpPos(null);
      });
    return () => {
      cancelled = true;
    };
  }, [client, publicKey, selectedMarket]);

  const filteredMarkets = useMemo(() => {
    const q = search.trim().toLowerCase();
    return markets.filter((m) => {
      if (activeOnly && !m.isActive) return false;
      if (!q) return true;
      return m.title.toLowerCase().includes(q) || String(m.marketId).includes(q);
    });
  }, [markets, activeOnly, search]);

  const activeMarkets = useMemo(() => markets.filter((m) => m.isActive), [markets]);
  const totalLiquidityUsdc = useMemo(
    () => activeMarkets.reduce((sum, m) => sum + m.poolValueUsdc, 0),
    [activeMarkets],
  );
  const activeGroups = useMemo(() => groups.filter((g) => !g.resolved), [groups]);
  const maxGroupDrift = useMemo(
    () => (activeGroups.length ? Math.max(...activeGroups.map((g) => g.driftPct)) : 0),
    [activeGroups],
  );

  // Live quote for selected market
  const swapQuote: { quote: SwapQuote | null; minOut: number; error: string | null } = useMemo(() => {
    if (!selectedMarket || !selectedMarket.isActive) {
      return { quote: null, minOut: 0, error: "Select an active unresolved market to quote swaps." };
    }
    const amt = Number(amountInput);
    if (!Number.isFinite(amt) || amt <= 0) {
      return { quote: null, minOut: 0, error: "Enter a positive trade amount." };
    }
    try {
      const q = quoteSwap(selectedMarket.rawAccount, direction, Math.round(amt * RAW_USDC));
      return { quote: q, minOut: minOutput(q, 100), error: null };
    } catch (err) {
      return { quote: null, minOut: 0, error: formatErr(err) };
    }
  }, [selectedMarket, amountInput, direction]);

  const lpSim = useMemo(() => {
    if (!selectedMarket || !selectedMarket.isActive) return null;
    const amt = Number(lpDepositInput);
    if (!Number.isFinite(amt) || amt <= 0) return null;
    return simulateLpDeposit(
      amt,
      Math.min(0.995, Math.max(0.005, selectedMarket.priceYes)),
      selectedMarket.lEff,
      selectedMarket.totalLpShares,
      selectedMarket.secondsLeft,
      selectedMarket.lZero,
    );
  }, [selectedMarket, lpDepositInput]);

  const lpPnl = useMemo(() => {
    if (!selectedMarket || !lpPos) return null;
    const shares = bnToNum(lpPos.shares) / RAW_USDC;
    const deposited = bnToNum(lpPos.collateralDeposited) / RAW_USDC;
    if (shares <= 0) return null;
    return lpPositionPnl(
      shares,
      Math.max(selectedMarket.totalLpShares, shares),
      deposited,
      Math.min(0.995, Math.max(0.005, selectedMarket.priceYes)),
      selectedMarket.lEff,
      bnToNum(selectedMarket.rawAccount.cumYesPerShare) / 2 ** 48 / RAW_USDC,
      bnToNum(selectedMarket.rawAccount.cumNoPerShare) / 2 ** 48 / RAW_USDC,
      bnToNum(lpPos.yesPerShareCheckpoint) / 2 ** 48 / RAW_USDC,
      bnToNum(lpPos.noPerShareCheckpoint) / 2 ** 48 / RAW_USDC,
      0,
      0,
      selectedMarket.reserveYesUsdc,
      selectedMarket.reserveNoUsdc,
    );
  }, [selectedMarket, lpPos]);

  const lvrCurve = useMemo(
    () => buildLvrCurve(selectedMarket?.lEff ?? 20),
    [selectedMarket?.lEff],
  );
  const decayCurve = useMemo(() => buildDecayCurve(), []);

  const currentTimeFraction = useMemo(() => {
    if (!selectedMarket) return 0.25;
    const total = Math.max(selectedMarket.endTs - selectedMarket.startTs, 1);
    const elapsed = total - selectedMarket.secondsLeft;
    return Math.min(1, Math.max(0, elapsed / total));
  }, [selectedMarket]);

  async function runSwap(marketPda: string, dir: SwapDirection, amtUsdc: number, minOutRaw: number) {
    if (!client) return;
    setBusyAction(`swap:${marketPda}`);
    setActionError(null);
    try {
      const sig = await client.send.swap(
        new PublicKey(marketPda),
        dir,
        Math.round(amtUsdc * RAW_USDC),
        minOutRaw,
      );
      addTxLog(`Swap ${dir} (${amtUsdc} units)`, sig);
      await Promise.all([refreshWallet(), loadOnChainData()]);
    } catch (err) {
      setActionError(formatErr(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleFaucet() {
    if (!publicKey) return;
    setBusyAction("faucet");
    setActionError(null);
    try {
      const res = await fundBurner(connection, publicKey);
      if (!res.funded) {
        setActionError(`Faucet notice: ${res.reason}`);
      } else {
        addTxLog(`Faucet +${res.usdc} mUSDC / +${res.sol} SOL`, res.signature);
        await refreshWallet();
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDepositLp() {
    if (!client || !selectedMarket) return;
    const amt = Number(lpDepositInput);
    if (!Number.isFinite(amt) || amt <= 0) return;
    setBusyAction("depositLp");
    setActionError(null);
    try {
      const sig = await client.send.depositLiquidity(new PublicKey(selectedMarket.pda), amt);
      addTxLog(`Deposit LP ${amt} mUSDC`, sig);
      await Promise.all([refreshWallet(), loadOnChainData()]);
    } catch (err) {
      setActionError(formatErr(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleWithdrawAllLp() {
    if (!client || !selectedMarket || !lpPos || lpPos.shares.lten(0)) return;
    setBusyAction("withdrawLp");
    setActionError(null);
    try {
      const sig = await client.send.withdrawLiquidity(
        new PublicKey(selectedMarket.pda),
        lpPos.shares,
      );
      addTxLog(`Withdraw LP shares`, sig);
      await Promise.all([refreshWallet(), loadOnChainData()]);
    } catch (err) {
      setActionError(formatErr(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleCreateQuickMarket() {
    if (!client) return;
    const deposit = Number(newDeposit);
    const seedBps = Number(newSeedBps);
    if (!newName.trim() || !Number.isFinite(deposit) || deposit < 5) {
      setActionError("Provide a market name and >= 5 mUSDC initial liquidity.");
      return;
    }
    setBusyAction("createMarket");
    setActionError(null);
    try {
      const res = await client.send.createMarket({
        name: newName.trim().slice(0, 64),
        durationSecs: 3600,
        initialPriceBps: Number.isFinite(seedBps) ? Math.min(9900, Math.max(100, seedBps)) : 5000,
        depositUsdc: deposit,
      });
      addTxLog(`Created market #${res.marketId}`, res.signature);
      setSelectedPda(res.marketPda);
      await Promise.all([refreshWallet(), loadOnChainData()]);
    } catch (err) {
      setActionError(formatErr(err));
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="brand">
            <span className="brand-mark">pm</span>
            <div>
              <h1>pm-AMM Risk Desk &amp; Coherence Studio</h1>
              <div className="sub">
                Solana Devnet · Program{" "}
                <a
                  href={solscanAccountUrl(DEVNET.programId.toBase58(), "devnet")}
                  target="_blank"
                  rel="noreferrer"
                >
                  GV1FM...N16y
                </a>{" "}
                · MIT Open Source
              </div>
            </div>
          </div>

          <div className="wallet-bar">
            <span className={`pill ${status === "ready" ? "ok" : "warn"}`}>
              Burner ({status}):{" "}
              {publicKey ? (
                <a
                  href={solscanAccountUrl(publicKey.toBase58(), "devnet")}
                  target="_blank"
                  rel="noreferrer"
                >
                  {publicKey.toBase58().slice(0, 5)}..{publicKey.toBase58().slice(-4)}
                </a>
              ) : (
                "..."
              )}
            </span>
            <span className="pill">
              {balances ? `${balances.usdc.toFixed(2)} mUSDC · ${balances.sol.toFixed(4)} SOL` : "..."}
            </span>
            <button
              className="btn primary"
              disabled={busyAction === "faucet" || !publicKey}
              onClick={handleFaucet}
            >
              {busyAction === "faucet" ? "Funding..." : "Faucet +1,000 mUSDC"}
            </button>
            <button
              className="btn"
              disabled={loadingChain}
              onClick={() => void loadOnChainData()}
            >
              {loadingChain ? "Syncing..." : "Refresh Devnet"}
            </button>
            <button
              className="btn"
              onClick={() => {
                const k = exportKey();
                if (k) void navigator.clipboard?.writeText(k);
              }}
            >
              Copy Key
            </button>
            <button className="btn" onClick={() => setImportPromptOpen((v) => !v)}>
              Import
            </button>
            <button className="btn" onClick={reset}>
              New Wallet
            </button>
          </div>
        </div>
      </header>

      <main className="container">
        {importPromptOpen && (
          <div className="card" style={{ marginBottom: 12 }}>
            <div className="toolbar" style={{ marginBottom: 0 }}>
              <input
                className="input"
                style={{ flex: 1 }}
                placeholder="Paste base58 devnet secret key to restore burner"
                value={importValue}
                onChange={(e) => setImportValue(e.target.value)}
              />
              <button
                className="btn primary"
                onClick={() => {
                  try {
                    importKey(importValue);
                    setImportPromptOpen(false);
                    setImportValue("");
                  } catch (err) {
                    setActionError(formatErr(err));
                  }
                }}
              >
                Load Key
              </button>
            </div>
          </div>
        )}

        {(walletError || chainError || actionError) && (
          <div className="error-banner">{actionError ?? chainError ?? walletError}</div>
        )}
        {balances && balances.sol === 0 && (
          <div className="error-banner" style={{ background: "var(--warn-bg)", borderColor: "var(--warn)", color: "var(--warn)" }}>
            Burner has 0 SOL for devnet tx fees (the pm-AMM faucet currently drips mUSDC before 12/01 event start; fund 0.05 devnet SOL via{" "}
            <a href="https://faucet.solana.com" target="_blank" rel="noreferrer">faucet.solana.com</a>{" "}
            for address <span className="mono">{publicKey?.toBase58()}</span>).
          </div>
        )}

        <section className="kpi-grid">
          <div className="card">
            <div className="kpi-label">Active / Total Devnet Markets</div>
            <div className="kpi-value">
              {activeMarkets.length} / {markets.length}
            </div>
            <div className="kpi-sub">Batched 443B filter via @pm-amm/sdk</div>
          </div>
          <div className="card">
            <div className="kpi-label">Active Pool Value Σ V(P)</div>
            <div className="kpi-value">${totalLiquidityUsdc.toFixed(2)}</div>
            <div className="kpi-sub">mUSDC across live unresolved markets</div>
          </div>
          <div className="card">
            <div className="kpi-label">Multi-Outcome Groups / Max Drift</div>
            <div className="kpi-value">
              {activeGroups.length} · {maxGroupDrift.toFixed(1)}%
            </div>
            <div className="kpi-sub">Coherence gap |Σ pᵢ − 100%|</div>
          </div>
          <div className="card">
            <div className="kpi-label">Selected Pool Daily LVR</div>
            <div className="kpi-value">
              {selectedMarket ? `$${selectedMarket.dailyLvrUsdc.toFixed(2)}/d` : "—"}
            </div>
            <div className="kpi-sub">
              {selectedMarket
                ? `${selectedMarket.dailyLvrPct.toFixed(2)}% of pool · E[W_T]=${selectedMarket.terminalWealth50PctUsdc.toFixed(2)}`
                : "Select a market"}
            </div>
          </div>
        </section>

        <div className="tabs">
          <button
            className={`tab-btn ${tab === "markets" ? "active" : ""}`}
            onClick={() => setTab("markets")}
          >
            1. Live Markets &amp; Burner Trading
          </button>
          <button
            className={`tab-btn ${tab === "lvr" ? "active" : ""}`}
            onClick={() => setTab("lvr")}
          >
            2. LVR &amp; Dynamic Decay Curves
          </button>
          <button
            className={`tab-btn ${tab === "groups" ? "active" : ""}`}
            onClick={() => setTab("groups")}
          >
            3. Multi-Outcome Coherence Scanner ({groups.length})
          </button>
        </div>

        {tab === "markets" && (
          <section className="main-split">
            <div className="card">
              <div className="toolbar">
                <input
                  className="input"
                  style={{ flex: 1 }}
                  placeholder="Filter by question or market ID..."
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                <label className="mono" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={activeOnly}
                    onChange={(e) => setActiveOnly(e.target.checked)}
                  />{" "}
                  Active unresolved only
                </label>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>ID</th>
                      <th>Question</th>
                      <th>YES</th>
                      <th>V(P) mUSDC</th>
                      <th>Daily LVR</th>
                      <th>Time Left</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredMarkets.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="mono" style={{ color: "var(--muted)" }}>
                          {loadingChain
                            ? "Fetching Solana devnet accounts..."
                            : "No matching markets found."}
                        </td>
                      </tr>
                    ) : (
                      filteredMarkets.map((m) => (
                        <tr
                          key={m.pda}
                          className={`clickable ${m.pda === selectedPda ? "selected" : ""}`}
                          onClick={() => setSelectedPda(m.pda)}
                        >
                          <td className="mono">#{m.marketId}</td>
                          <td>{m.title}</td>
                          <td className="mono">{(m.priceYes * 100).toFixed(1)}%</td>
                          <td className="mono">${m.poolValueUsdc.toFixed(2)}</td>
                          <td className="mono">
                            ${m.dailyLvrUsdc.toFixed(2)} ({m.dailyLvrPct.toFixed(1)}%)
                          </td>
                          <td className="mono">
                            {m.secondsLeft > 0 ? formatTimeRemaining(m.endTs) : "Expired"}
                          </td>
                          <td>
                            {m.isResolved ? (
                              <span className="badge resolved">
                                Resolved: {m.winner?.toUpperCase()}
                              </span>
                            ) : m.isExpired ? (
                              <span className="badge expired">Expired</span>
                            ) : (
                              <span className="badge live">Live</span>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="form-grid">
              <div className="card">
                <div className="kpi-label">One-Tap Exact-Quote Execution</div>
                {selectedMarket ? (
                  <>
                    <h3 style={{ margin: "6px 0 8px", fontSize: 16 }}>{selectedMarket.title}</h3>
                    <div className="mono" style={{ fontSize: 11, color: "var(--muted)", marginBottom: 10 }}>
                      PDA:{" "}
                      <a
                        href={solscanAccountUrl(selectedMarket.pda, "devnet")}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {selectedMarket.pda.slice(0, 8)}...{selectedMarket.pda.slice(-6)}
                      </a>{" "}
                      · L_eff=${selectedMarket.lEff.toFixed(2)}
                    </div>

                    <div className="form-grid">
                      <div className="field">
                        <label>Swap Direction</label>
                        <select
                          className="select"
                          style={{ width: "100%" }}
                          value={direction}
                          onChange={(e) => setDirection(e.target.value as SwapDirection)}
                        >
                          {DIRECTIONS.map((d) => (
                            <option key={d.value} value={d.value}>
                              {d.label}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="field">
                        <label>Amount In (human units: mUSDC or outcome tokens)</label>
                        <input
                          className="input"
                          style={{ width: "100%" }}
                          value={amountInput}
                          onChange={(e) => setAmountInput(e.target.value)}
                        />
                      </div>
                      <div className="quote-box">
                        {swapQuote.quote ? (
                          <>
                            <div>
                              Expected Out:{" "}
                              <strong>{(swapQuote.quote.out / RAW_USDC).toFixed(4)}</strong>
                            </div>
                            <div>
                              Protocol + Creator Fee (2%):{" "}
                              {(swapQuote.quote.fee / RAW_USDC).toFixed(4)} mUSDC
                            </div>
                            <div>
                              Avg Fill Price: {swapQuote.quote.avgPrice.toFixed(4)} · MinOut (1%
                              slippage): {(swapQuote.minOut / RAW_USDC).toFixed(4)}
                            </div>
                          </>
                        ) : (
                          <div>{swapQuote.error}</div>
                        )}
                      </div>
                      <button
                        className="btn primary"
                        disabled={!swapQuote.quote || busyAction !== null}
                        onClick={() =>
                          swapQuote.quote &&
                          void runSwap(
                            selectedMarket.pda,
                            direction,
                            Number(amountInput),
                            swapQuote.minOut,
                          )
                        }
                      >
                        {busyAction?.startsWith("swap:")
                          ? "Sending to Solana Devnet..."
                          : "Execute Swap with Burner Wallet"}
                      </button>
                    </div>
                  </>
                ) : (
                  <p className="kpi-sub">Select any market row to inspect live quotes.</p>
                )}
              </div>

              {selectedMarket && (
                <div className="card">
                  <div className="kpi-label">LP Liquidity &amp; Yield Guard (Dynamic dCₜ)</div>
                  <div className="form-grid" style={{ marginTop: 8 }}>
                    <div className="field">
                      <label>Deposit mUSDC</label>
                      <input
                        className="input"
                        style={{ width: "100%" }}
                        value={lpDepositInput}
                        onChange={(e) => setLpDepositInput(e.target.value)}
                      />
                    </div>
                    {lpSim && (
                      <div className="quote-box">
                        <div>
                          Est Pool Share: <strong>{lpSim.poolSharePct.toFixed(2)}%</strong> · New
                          Pool V(P): ${lpSim.newPoolValue.toFixed(2)}
                        </div>
                        <div>Est Daily Yield / Decay Target: ${lpSim.estDailyYield.toFixed(3)}/d</div>
                      </div>
                    )}
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button
                        className="btn"
                        disabled={!selectedMarket.isActive || busyAction !== null}
                        onClick={() => void handleDepositLp()}
                      >
                        Deposit LP
                      </button>
                      {lpPnl && lpPos && (
                        <button
                          className="btn"
                          disabled={busyAction !== null}
                          onClick={() => void handleWithdrawAllLp()}
                        >
                          Withdraw My LP (${lpPnl.currentValue.toFixed(2)})
                        </button>
                      )}
                    </div>
                    {lpPnl && (
                      <div className="quote-box">
                        <div>
                          My LP Current Value: <strong>${lpPnl.currentValue.toFixed(2)}</strong> (
                          {lpPnl.pnl >= 0 ? "+" : ""}
                          {lpPnl.pnl.toFixed(2)} / {lpPnl.pnlPct.toFixed(1)}%)
                        </div>
                        <div>
                          Pending Residuals dCₜ: ${lpPnl.residualsValue.toFixed(3)} · Share:{" "}
                          {lpPnl.poolSharePct.toFixed(2)}%
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <div className="card">
                <div className="kpi-label">Launch Sandbox Market on Devnet (1h Duration)</div>
                <div className="form-grid" style={{ marginTop: 8 }}>
                  <div className="field">
                    <label>Question (max 64 bytes)</label>
                    <input
                      className="input"
                      style={{ width: "100%" }}
                      value={newName}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  </div>
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                    <div className="field">
                      <label>Seed mUSDC (&gt;=5)</label>
                      <input
                        className="input"
                        style={{ width: "100%" }}
                        value={newDeposit}
                        onChange={(e) => setNewDeposit(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>Initial Price (bps 100..9900)</label>
                      <input
                        className="input"
                        style={{ width: "100%" }}
                        value={newSeedBps}
                        onChange={(e) => setNewSeedBps(e.target.value)}
                      />
                    </div>
                  </div>
                  <button
                    className="btn"
                    disabled={busyAction !== null || !client}
                    onClick={() => void handleCreateQuickMarket()}
                  >
                    {busyAction === "createMarket"
                      ? "Deploying Market PDA..."
                      : "Create & Seed Devnet Market"}
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        {tab === "lvr" && (
          <LvrCurveChart
            lvrPoints={lvrCurve}
            decayPoints={decayCurve}
            currentPrice={selectedMarket?.priceYes ?? 0.5}
            currentPoolUsdc={selectedMarket?.poolValueUsdc ?? 10}
            currentTimeFraction={currentTimeFraction}
          />
        )}

        {tab === "groups" && (
          <section className="card">
            <div className="kpi-label" style={{ marginBottom: 8 }}>
              Multi-Outcome Coherence Arbitrage Monitor (Target Σ pᵢ = 100%)
            </div>
            {groups.length === 0 ? (
              <p className="kpi-sub">No GroupMarket accounts returned yet from devnet.</p>
            ) : (
              <div className="form-grid">
                {groups.map((g) => (
                  <div key={g.groupPda} className="quote-box">
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                      <strong>
                        Group #{g.groupId}: {g.title}
                      </strong>
                      <span>
                        Σ pᵢ = <strong>{(g.sumProbabilities * 100).toFixed(2)}%</strong> · Drift:{" "}
                        <strong>{g.driftPct.toFixed(2)}%</strong>{" "}
                        {g.resolved ? "(Resolved)" : ""}
                      </span>
                    </div>
                    <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {g.legs.map((leg) => (
                        <span key={leg.marketPda} className="pill">
                          {leg.title}: {(leg.priceYes * 100).toFixed(1)}%
                        </span>
                      ))}
                    </div>
                    {g.recommendedAction && (
                      <div style={{ marginTop: 8, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
                        <span>{g.recommendedAction.reason}</span>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                          <button
                            className="btn"
                            onClick={() =>
                              setExpandedGroupPda((prev) => (prev === g.groupPda ? null : g.groupPda))
                            }
                          >
                            {expandedGroupPda === g.groupPda ? "Hide Keeper Plan" : "Preview Keeper Plan"}
                          </button>
                          <button
                            className="btn primary"
                            disabled={busyAction !== null || !client}
                            onClick={() => {
                              const targetSnap = marketsByPda.get(g.recommendedAction!.marketPda);
                              if (!targetSnap) return;
                              const q = quoteSwap(
                                targetSnap.rawAccount,
                                g.recommendedAction!.direction,
                                g.recommendedAction!.suggestedBetUsdc * RAW_USDC,
                              );
                              void runSwap(
                                targetSnap.pda,
                                g.recommendedAction!.direction,
                                g.recommendedAction!.suggestedBetUsdc,
                                minOutput(q, 150),
                              );
                            }}
                          >
                            Execute ${g.recommendedAction.suggestedBetUsdc} Arb Trade
                          </button>
                        </div>
                      </div>
                    )}
                    {expandedGroupPda === g.groupPda && (() => {
                      const plan = computeCoherenceRebalancePlan(g, marketsByPda, {
                        stepUsdc: 5,
                        maxSteps: 6,
                      });
                      return (
                        <div className="card" style={{ marginTop: 8, padding: "8px 10px" }}>
                          <div className="mono" style={{ fontSize: 12 }}>
                            Multi-Step Keeper Simulation: Drift{" "}
                            <strong>{plan.initialDriftPct.toFixed(2)}%</strong> →{" "}
                            <strong>{plan.projectedDriftPct.toFixed(2)}%</strong> (Σ{" "}
                            {(plan.initialSum * 100).toFixed(1)}% →{" "}
                            {(plan.projectedSum * 100).toFixed(1)}%)
                          </div>
                          {plan.orders.map((o, idx) => (
                            <div key={`${o.marketPda}-${idx}`} className="mono" style={{ fontSize: 11, color: "var(--muted)" }}>
                              Step {idx + 1}: {o.direction} ${o.amountUsdc} on &quot;{o.title}&quot; → projected YES {(o.projectedPriceYes * 100).toFixed(1)}%
                            </div>
                          ))}
                        </div>
                      );
                    })()}
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {txLogs.length > 0 && (
          <section className="card tx-log">
            <div className="kpi-label" style={{ marginBottom: 6 }}>
              Verified On-Chain Devnet Transactions
            </div>
            {txLogs.map((item) => (
              <div key={item.sig} className="mono" style={{ fontSize: 12, padding: "4px 0" }}>
                [{item.ts}] {item.label} →{" "}
                <a href={solscanTxUrl(item.sig, "devnet")} target="_blank" rel="noreferrer">
                  {item.sig.slice(0, 14)}...{item.sig.slice(-10)} ↗
                </a>
              </div>
            ))}
          </section>
        )}
      </main>
    </>
  );
}
