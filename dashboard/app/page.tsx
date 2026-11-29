"use client";

import React, { useState, useEffect, useCallback, useId, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import { useWallet, useConnection } from "@solana/wallet-adapter-react";
import { PublicKey, Transaction } from "@solana/web3.js";
import fallbackRunData from "../data/demo-run-fallback.json";
import {
  availableBondSol,
  fetchOnChainState,
  isProviderInsured,
  OnChainConfig,
  OnChainDispute,
  OnChainProvider,
  PROGRAM_ID,
} from "../lib/solana";
import {
  buildClaimTimeoutTransaction,
  buildTopUpTransaction,
} from "../lib/dispute-client";
import {
  mergeProvidersWithRegistry,
  RegistryMetadata,
} from "../lib/providers-config";
import { loadLiveRun, saveLiveRun } from "../lib/live-run";
import { ToastProvider, useToast } from "../components/Toast";
import type { DisputeVoteTallyInfo } from "../components/ArbiterTab";

const WalletProvider = dynamic(() => import("../components/WalletProvider"), { ssr: false });
const WalletButton = dynamic(() => import("../components/WalletButton"), { ssr: false });
const PlaygroundTab = dynamic(() => import("../components/PlaygroundTab"), { ssr: false });
const RegisterProviderTab = dynamic(() => import("../components/RegisterProviderTab"), { ssr: false });
const ArbiterTab = dynamic(() => import("../components/ArbiterTab"), { ssr: false });

interface StepRecord {
  step: number;
  title: string;
  status: string;
  description: string;
  txSignature?: string;
  explorerUrl?: string;
  details?: Record<string, any>;
}

interface ProviderHealth {
  status: string;
  provider?: string;
  specHash?: string;
  uptime?: number;
  network?: string;
}

const DEFAULT_RPC_URL =
  process.env.NEXT_PUBLIC_SOLANA_RPC_URL || "https://api.devnet.solana.com";
const DEFAULT_PROVIDER_URL =
  process.env.NEXT_PUBLIC_PROVIDER_API_URL || "http://127.0.0.1:3402";

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(value).then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      });
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="text-[11px] font-mono px-2 py-0.5 rounded text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] transition-colors"
      aria-label={`Copy ${label || "value"}`}
    >
      {copied ? "✓ Copied" : "Copy"}
    </button>
  );
}

function DashboardInner({
  rpcUrl,
  setRpcUrl,
}: {
  rpcUrl: string;
  setRpcUrl: (url: string) => void;
}) {
  const [activeTab, setActiveTab] = useState<
    "playground" | "register" | "timeline" | "providers" | "disputes" | "arbiter" | "architecture"
  >("playground");
  const [demoData, setDemoData] = useState<any>(fallbackRunData);
  const [isUsingFallback, setIsUsingFallback] = useState<boolean>(true);

  const [onChainProviders, setOnChainProviders] = useState<OnChainProvider[]>([]);
  const [onChainDisputes, setOnChainDisputes] = useState<OnChainDispute[]>([]);
  const [onChainConfig, setOnChainConfig] = useState<OnChainConfig | null>(null);
  const [registryEntries, setRegistryEntries] = useState<RegistryMetadata[]>([]);
  const [chainLoading, setChainLoading] = useState<boolean>(false);
  const [chainError, setChainError] = useState<string | null>(null);
  const [providerHealth, setProviderHealth] = useState<ProviderHealth | null>(null);
  const [apiStatus, setApiStatus] = useState<"checking" | "online" | "offline">("checking");
  const [voteTallies, setVoteTallies] = useState<Record<string, DisputeVoteTallyInfo>>({});
  const [minBuyerCloseWaitSec, setMinBuyerCloseWaitSec] = useState<number>(86400);
  const [votingKey, setVotingKey] = useState<string | null>(null);
  const [closingPdas, setClosingPdas] = useState<Set<string>>(() => new Set());
  const [claimingPdas, setClaimingPdas] = useState<Set<string>>(() => new Set());
  const [nowUnix, setNowUnix] = useState<number>(() => Math.floor(Date.now() / 1000));
  const [topUpAmounts, setTopUpAmounts] = useState<Record<string, string>>({});
  const [topUpLoadingWallet, setTopUpLoadingWallet] = useState<string | null>(null);

  const { publicKey, connected, sendTransaction, signMessage, signTransaction } = useWallet();
  const { connection } = useConnection();
  const { toast } = useToast();

  const tableCaptionId = useId();
  const loadSeqRef = useRef(0);
  const voteFetchSeqRef = useRef(0);
  const voteMutationEpochRef = useRef(0);
  const currentViewer = publicKey?.toBase58() || "";
  const activeViewerRef = useRef(currentViewer);
  activeViewerRef.current = currentViewer;

  const isLocalhostRpc =
    rpcUrl.includes("127.0.0.1") || rpcUrl.includes("localhost");
  const isApiClusterMismatch =
    isLocalhostRpc &&
    !DEFAULT_PROVIDER_URL.includes("127.0.0.1") &&
    !DEFAULT_PROVIDER_URL.includes("localhost");

  const loadLiveState = useCallback(async (targetRpc: string) => {
    const reqId = ++loadSeqRef.current;
    setChainLoading(true);
    setChainError(null);
    try {
      const { providers, disputes, config } = await fetchOnChainState(targetRpc);
      if (reqId !== loadSeqRef.current) return;
      setOnChainProviders(providers);
      setOnChainDisputes(disputes);
      setOnChainConfig(config);
    } catch (err: any) {
      if (reqId !== loadSeqRef.current) return;
      setChainError(err?.message || "Unable to reach Solana RPC");
      setOnChainProviders([]);
      setOnChainDisputes([]);
      setOnChainConfig(null);
    } finally {
      if (reqId === loadSeqRef.current) {
        setChainLoading(false);
      }
    }
  }, []);

  const refreshVoteTallies = useCallback(async () => {
    if (isApiClusterMismatch) return;
    const expectedViewer = activeViewerRef.current;
    const reqId = ++voteFetchSeqRef.current;
    const mutationEpoch = voteMutationEpochRef.current;
    try {
      const viewerQuery = expectedViewer
        ? `?viewer=${encodeURIComponent(expectedViewer)}`
        : "";
      const vRes = await fetch(`${DEFAULT_PROVIDER_URL}/disputes/votes${viewerQuery}`).catch(
        () => null
      );
      if (!vRes || !vRes.ok) return;
      const vData = await vRes.json().catch(() => null);
      if (
        reqId !== voteFetchSeqRef.current ||
        expectedViewer !== activeViewerRef.current ||
        mutationEpoch !== voteMutationEpochRef.current
      ) {
        return;
      }
      if (vData && typeof vData.tallies === "object" && vData.tallies) {
        setVoteTallies(vData.tallies);
      }
      if (typeof vData?.minBuyerCloseWaitSec === "number" && vData.minBuyerCloseWaitSec > 0) {
        setMinBuyerCloseWaitSec(vData.minBuyerCloseWaitSec);
      }
    } catch {
      // ignore transient poll failures
    }
  }, [isApiClusterMismatch]);

  const refreshHealthAndRegistry = useCallback(async () => {
    setApiStatus((cur) => (cur === "online" ? "online" : "checking"));
    try {
      const [hRes, rRes] = await Promise.all([
        fetch(`${DEFAULT_PROVIDER_URL}/health`).catch(() => null),
        fetch(`${DEFAULT_PROVIDER_URL}/providers/registry`).catch(() => null),
        refreshVoteTallies(),
      ]);
      if (hRes && hRes.ok) {
        const h = await hRes.json().catch(() => null);
        if (h && h.status === "ok") {
          setProviderHealth(h);
          setApiStatus("online");
        } else {
          setProviderHealth(null);
          setApiStatus("offline");
        }
      } else {
        setProviderHealth(null);
        setApiStatus("offline");
      }

      if (rRes && rRes.ok) {
        const data = await rRes.json().catch(() => null);
        if (data && Array.isArray(data.providers)) {
          setRegistryEntries(data.providers);
        }
      }
    } catch {
      setProviderHealth(null);
      setApiStatus("offline");
    }
  }, [refreshVoteTallies]);

  useEffect(() => {
    refreshVoteTallies();
  }, [currentViewer, refreshVoteTallies]);

  useEffect(() => {
    const id = setInterval(() => {
      setNowUnix(Math.floor(Date.now() / 1000));
      if (activeTab === "disputes" || activeTab === "arbiter") {
        refreshVoteTallies();
      }
    }, 10_000);
    return () => clearInterval(id);
  }, [activeTab, refreshVoteTallies]);

  // Automatically retry waking the free-tier Render API up to 2 times if offline on initial load
  useEffect(() => {
    if (apiStatus !== "offline") return;
    const t = setTimeout(() => {
      refreshHealthAndRegistry();
    }, 10_000);
    return () => clearTimeout(t);
  }, [apiStatus, refreshHealthAndRegistry]);

  useEffect(() => {
    const cachedLiveRun = loadLiveRun();
    if (cachedLiveRun && cachedLiveRun.steps) {
      setDemoData(cachedLiveRun);
      setIsUsingFallback(false);
    } else {
      fetch("/demo-run.json")
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
          if (data && data.steps && data.isSample !== true) {
            setDemoData(data);
            setIsUsingFallback(false);
          }
        })
        .catch(() => {});
    }

    refreshHealthAndRegistry();
    loadLiveState(rpcUrl);
  }, [loadLiveState, refreshHealthAndRegistry, rpcUrl]);

  const handleClusterSwitch = (nextRpc: string) => {
    setRpcUrl(nextRpc);
    loadLiveState(nextRpc);
  };

  const handleFullRefresh = useCallback(() => {
    loadLiveState(rpcUrl);
    refreshHealthAndRegistry();
  }, [loadLiveState, refreshHealthAndRegistry, rpcUrl]);

  const handleRunUpdate = useCallback((runObj: any) => {
    setDemoData(runObj);
    setIsUsingFallback(false);
    saveLiveRun(runObj);
  }, []);

  const mergedProviders = useMemo(
    () => mergeProvidersWithRegistry(onChainProviders, registryEntries),
    [onChainProviders, registryEntries]
  );

  const explorerTxUrl = (sig: string, explicitUrl?: string) => {
    if (explicitUrl) return explicitUrl;
    if (isLocalhostRpc) {
      return `https://explorer.solana.com/tx/${sig}?cluster=custom&customUrl=${encodeURIComponent("http://127.0.0.1:8899")}`;
    }
    return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
  };

  const handleTopUpBond = async (providerWallet: string) => {
    if (!connected || !publicKey || publicKey.toBase58() !== providerWallet) {
      toast({
        type: "error",
        text: "Connect the owning provider wallet to top up its bond.",
      });
      return;
    }

    const rawAmount =
      topUpAmounts[providerWallet] === undefined ? "0.05" : topUpAmounts[providerWallet].trim();
    const solAmount = parseFloat(rawAmount);
    if (!rawAmount || !Number.isFinite(solAmount) || solAmount <= 0) {
      toast({ type: "error", text: "Enter a positive SOL amount to top up." });
      return;
    }

    setTopUpLoadingWallet(providerWallet);
    try {
      const lamports = BigInt(Math.round(solAmount * 1_000_000_000));
      const tx = await buildTopUpTransaction({
        connection,
        providerWallet: publicKey,
        amountLamports: lamports,
      });

      const sig = await sendTransaction(tx, connection);
      const conf = await connection.confirmTransaction(
        {
          signature: sig,
          blockhash: tx.recentBlockhash!,
          lastValidBlockHeight: tx.lastValidBlockHeight!,
        },
        "confirmed"
      );
      if (conf.value.err) {
        throw new Error(`Top-up transaction failed on-chain: ${JSON.stringify(conf.value.err)}`);
      }

      toast({
        type: "success",
        text: `Topped up bond by +${solAmount.toFixed(4)} SOL!`,
        link: { label: "Explorer", href: explorerTxUrl(sig) },
      });

      handleFullRefresh();
    } catch (err: any) {
      const msg = err?.message || "Top-up failed";
      toast({
        type: msg.toLowerCase().includes("user rejected") ? "warning" : "error",
        text: msg.toLowerCase().includes("user rejected") ? "Top-up cancelled." : msg,
      });
    } finally {
      setTopUpLoadingWallet(null);
    }
  };

  const handleCastVote = async (disputePda: string, choice: "buyer" | "provider") => {
    if (isApiClusterMismatch) {
      toast({
        type: "error",
        text: "Cluster mismatch: backend voting API runs on Devnet. Switch cluster selector to Devnet.",
      });
      return;
    }
    if (!connected || !publicKey) {
      toast({ type: "info", text: "Connect a wallet first to vote on this dispute." });
      return;
    }
    if (!signMessage) {
      toast({
        type: "error",
        text: "Your wallet adapter does not support message signing (signMessage).",
      });
      return;
    }

    const key = `${disputePda}:${choice}`;
    setVotingKey(key);
    try {
      const wallet = publicKey.toBase58();
      const chRes = await fetch(
        `${DEFAULT_PROVIDER_URL}/disputes/challenge?disputePda=${encodeURIComponent(
          disputePda
        )}&wallet=${encodeURIComponent(wallet)}&choice=${encodeURIComponent(choice)}`
      );
      const chData = await chRes.json();
      if (!chRes.ok || !chData.nonce || !chData.message) {
        throw new Error(chData.error || `Challenge error (HTTP ${chRes.status})`);
      }

      const sigBytes = await signMessage(new TextEncoder().encode(chData.message));
      const signatureBase64 = Buffer.from(sigBytes).toString("base64");

      const voteRes = await fetch(`${DEFAULT_PROVIDER_URL}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet,
          choice,
          nonce: chData.nonce,
          signatureBase64,
        }),
      });
      const voteData = await voteRes.json();
      if (!voteRes.ok) {
        throw new Error(voteData.error || `Vote rejected (HTTP ${voteRes.status})`);
      }

      voteMutationEpochRef.current += 1;
      if (voteData.tally && wallet === activeViewerRef.current) {
        setVoteTallies((prev) => ({
          ...prev,
          [disputePda]: voteData.tally,
        }));
      } else {
        refreshVoteTallies();
      }

      toast({
        type: "success",
        text: `Recorded your vote for ${choice === "buyer" ? "Buyer" : "Provider"} on ${disputePda.slice(0, 6)}…`,
      });
    } catch (err: any) {
      const msg = err?.message || "Failed to submit vote";
      toast({
        type: msg.toLowerCase().includes("user rejected") ? "warning" : "error",
        text: msg.toLowerCase().includes("user rejected") ? "Vote cancelled." : msg,
      });
    } finally {
      setVotingKey(null);
    }
  };

  const handleBuyerCloseDispute = async (dispute: OnChainDispute) => {
    if (isApiClusterMismatch) {
      toast({
        type: "error",
        text: "Cluster mismatch: backend buyer-close API runs on Devnet. Switch cluster selector to Devnet.",
      });
      return;
    }
    if (!connected || !publicKey) {
      toast({ type: "info", text: "Connect the buyer wallet to close this dispute." });
      return;
    }
    if (publicKey.toBase58() !== dispute.buyer) {
      toast({
        type: "error",
        text: "Only the dispute buyer (or Arbiter) can close an open dispute.",
      });
      return;
    }
    if (!signTransaction) {
      toast({
        type: "error",
        text: "Connected wallet must support signTransaction to co-sign buyer close.",
      });
      return;
    }

    setClosingPdas((prev) => new Set(prev).add(dispute.pda));
    try {
      const res = await fetch(`${DEFAULT_PROVIDER_URL}/disputes/buyer-close`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda: dispute.pda,
          wallet: publicKey.toBase58(),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.transactionBase64) {
        throw new Error(data.error || `Buyer close failed (HTTP ${res.status})`);
      }

      const rawTx = Transaction.from(Buffer.from(data.transactionBase64, "base64"));
      const signedTx = await signTransaction(rawTx);
      const sig = await connection.sendRawTransaction(signedTx.serialize());
      const conf = await connection.confirmTransaction(
        {
          signature: sig,
          blockhash: data.blockhash,
          lastValidBlockHeight: data.lastValidBlockHeight,
        },
        "confirmed"
      );
      if (conf.value.err) {
        throw new Error(`Buyer close failed on-chain: ${JSON.stringify(conf.value.err)}`);
      }

      toast({
        type: data.ruling === "BuyerWins" ? "success" : "info",
        text: `Closed by community vote (${data.buyerVotes} Buyer vs ${data.providerVotes} Provider) -> ${data.ruling}`,
        link: { label: "Explorer", href: explorerTxUrl(sig) },
      });
      handleFullRefresh();
    } catch (err: any) {
      const msg = err?.message || "Buyer vote-close failed";
      toast({
        type: msg.toLowerCase().includes("user rejected") ? "warning" : "error",
        text: msg.toLowerCase().includes("user rejected") ? "Buyer close cancelled." : msg,
      });
    } finally {
      setClosingPdas((prev) => {
        const next = new Set(prev);
        next.delete(dispute.pda);
        return next;
      });
    }
  };

  const handleClaimTimeout = async (dispute: OnChainDispute) => {
    if (!connected || !publicKey || publicKey.toBase58() !== dispute.buyer) {
      toast({ type: "info", text: "Connect the dispute buyer wallet to claim a timeout refund." });
      return;
    }
    setClaimingPdas((prev) => new Set(prev).add(dispute.pda));
    try {
      const tx = await buildClaimTimeoutTransaction({
        connection,
        callerPubkey: publicKey,
        disputePda: new PublicKey(dispute.pda),
        providerWallet: new PublicKey(dispute.provider),
        buyerWallet: new PublicKey(dispute.buyer),
      });
      const sig = await sendTransaction(tx, connection);
      const conf = await connection.confirmTransaction(
        {
          signature: sig,
          blockhash: tx.recentBlockhash!,
          lastValidBlockHeight: tx.lastValidBlockHeight!,
        },
        "confirmed"
      );
      if (conf.value.err) {
        throw new Error(`Claim timeout failed on-chain: ${JSON.stringify(conf.value.err)}`);
      }
      toast({
        type: "success",
        text: "Timeout refund settled on Solana!",
        link: { label: "Explorer", href: explorerTxUrl(sig) },
      });
      handleFullRefresh();
    } catch (err: any) {
      const msg = err?.message || "Claim timeout failed";
      toast({
        type: msg.toLowerCase().includes("user rejected") ? "warning" : "error",
        text: msg.toLowerCase().includes("user rejected")
          ? "Timeout claim cancelled."
          : msg,
      });
    } finally {
      setClaimingPdas((prev) => {
        const next = new Set(prev);
        next.delete(dispute.pda);
        return next;
      });
    }
  };

  const programIdStr = PROGRAM_ID.toBase58();
  const hasLiveProviders = onChainProviders.length > 0;
  const hasLiveDisputes = onChainDisputes.length > 0;

  const totalStakedSol = hasLiveProviders
    ? onChainProviders.reduce((acc, p) => acc + p.bondSol, 0)
    : 0.15;
  const totalSlashedSol = hasLiveProviders
    ? onChainProviders.reduce((acc, p) => acc + p.totalSlashedSol, 0)
    : 0.01;
  const providerCount = hasLiveProviders ? onChainProviders.length : 3;
  const disputeCount = hasLiveDisputes ? onChainDisputes.length : 1;
  const openDisputeCount = onChainDisputes.filter((d) => d.status === "Open").length;

  const tabs = [
    { id: "playground", label: "⚡ Live x402 Playground" },
    { id: "register", label: "+ Register Provider" },
    { id: "timeline", label: "Execution Timeline" },
    {
      id: "providers",
      label: `Providers (${hasLiveProviders ? onChainProviders.length : "Sample"})`,
    },
    {
      id: "disputes",
      label: `Disputes (${hasLiveDisputes ? onChainDisputes.length : "Sample"})`,
    },
    {
      id: "arbiter",
      label: openDisputeCount > 0 ? `⚖ Arbiter (${openDisputeCount} Open)` : "⚖ Arbiter",
    },
    { id: "architecture", label: "Architecture" },
  ] as const;

  const effectiveBuyerCloseWaitSec = Math.max(
    minBuyerCloseWaitSec,
    onChainConfig?.resolveTimeoutSec || 86400
  );

  const formatCountdown = (seconds: number) => {
    const s = Math.max(0, Math.floor(seconds));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${rem}s`;
    return `${rem}s`;
  };

  return (
    <div className="w-full min-h-screen flex flex-col">
      {/* Full-Width Top Navigation Bar */}
      <header className="w-full border-b border-white/10 px-6 lg:px-10 py-5 flex flex-col xl:flex-row xl:items-center justify-between gap-4">
        <div className="flex flex-col sm:flex-row sm:items-baseline gap-2 sm:gap-4">
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Justice<span className="text-emerald-400">402</span>
          </h1>
          <span className="text-xs font-mono text-zinc-400">
            v1.0 · {isLocalhostRpc ? "Localnet" : "Devnet"} · Bonded x402 Payment Insurance
          </span>
        </div>

        {/* Utility Controls */}
        <div className="flex flex-wrap items-center gap-3 text-xs font-mono text-zinc-300">
          <div className="inline-flex items-center bg-zinc-900 border border-white/10 rounded-lg p-0.5">
            <button
              type="button"
              onClick={() => handleClusterSwitch("http://127.0.0.1:8899")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                isLocalhostRpc
                  ? "bg-zinc-800 text-white font-medium"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Localhost
            </button>
            <button
              type="button"
              onClick={() => handleClusterSwitch("https://api.devnet.solana.com")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                !isLocalhostRpc
                  ? "bg-zinc-800 text-white font-medium"
                  : "text-zinc-400 hover:text-zinc-200"
              }`}
            >
              Devnet
            </button>
          </div>

          <span className="text-zinc-700" aria-hidden="true">|</span>

          <a
            href={
              isLocalhostRpc
                ? `https://explorer.solana.com/address/${programIdStr}?cluster=custom&customUrl=${encodeURIComponent("http://127.0.0.1:8899")}`
                : `https://explorer.solana.com/address/${programIdStr}?cluster=devnet`
            }
            target="_blank"
            rel="noreferrer"
            className="text-zinc-400 hover:text-emerald-300 transition-colors"
            title={`Program ID: ${programIdStr}`}
          >
            {programIdStr.slice(0, 5)}…{programIdStr.slice(-4)} ↗
          </a>

          <span className="text-zinc-700" aria-hidden="true">|</span>

          <span
            className={`inline-flex items-center gap-1.5 ${
              apiStatus === "online"
                ? "text-emerald-300"
                : apiStatus === "checking"
                ? "text-amber-300"
                : "text-zinc-400"
            }`}
            title={
              apiStatus === "online"
                ? `Connected to ${DEFAULT_PROVIDER_URL}`
                : `Waiting for ${DEFAULT_PROVIDER_URL}/health`
            }
          >
            <span
              aria-hidden="true"
              className={apiStatus === "checking" ? "animate-pulse" : ""}
            >
              {apiStatus === "online" ? "●" : apiStatus === "checking" ? "◌" : "○"}
            </span>
            <span>
              {apiStatus === "online"
                ? "API Online"
                : apiStatus === "checking"
                ? "API Connecting…"
                : "API Offline"}
            </span>
          </span>

          <span className="text-zinc-700" aria-hidden="true">|</span>

          <WalletButton />

          <button
            type="button"
            onClick={handleFullRefresh}
            className="ml-1 px-3 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-white/10 text-zinc-200 transition-colors"
            title="Refresh on-chain accounts"
          >
            {chainLoading ? "Syncing…" : "↻ Refresh"}
          </button>
        </div>
      </header>

      <main className="w-full flex-1 px-6 lg:px-10 py-6 space-y-6">
        {/* Full-Width Unified KPI Strip */}
        <section
          aria-label="Protocol metrics"
          className="grid grid-cols-2 lg:grid-cols-4 bg-zinc-900/50 border border-white/10 rounded-xl divide-y lg:divide-y-0 lg:divide-x divide-white/10"
        >
          <div className="p-4 sm:p-5">
            <span className="text-xs text-zinc-400 block mb-1">Total Bond Staked</span>
            <span className="font-display text-2xl font-semibold text-white tabular-nums">
              {chainLoading && !hasLiveProviders ? "—" : totalStakedSol.toFixed(4)}{" "}
              <span className="text-xs font-mono font-normal text-zinc-400">SOL</span>
            </span>
          </div>
          <div className="p-4 sm:p-5">
            <span className="text-xs text-zinc-400 block mb-1">Registered Providers</span>
            <span className="font-display text-2xl font-semibold text-white tabular-nums">
              {chainLoading && !hasLiveProviders ? "—" : providerCount}{" "}
              <span className="text-xs font-mono font-normal text-zinc-500">
                {chainLoading && !hasLiveProviders
                  ? "syncing"
                  : hasLiveProviders
                  ? "on-chain"
                  : "sample"}
              </span>
            </span>
          </div>
          <div className="p-4 sm:p-5">
            <span className="text-xs text-zinc-400 block mb-1">Disputes Tracked</span>
            <span className="font-display text-2xl font-semibold text-white tabular-nums">
              {chainLoading && !hasLiveDisputes ? "—" : disputeCount}{" "}
              <span className="text-xs font-mono font-normal text-zinc-500">
                {chainLoading && !hasLiveDisputes
                  ? "syncing"
                  : hasLiveDisputes
                  ? "on-chain"
                  : "sample"}
              </span>
            </span>
          </div>
          <div className="p-4 sm:p-5">
            <span className="text-xs text-zinc-400 block mb-1">Total Bond Slashed</span>
            <span className="font-display text-2xl font-semibold text-rose-300 tabular-nums">
              {chainLoading && !hasLiveProviders ? "—" : totalSlashedSol.toFixed(4)}{" "}
              <span className="text-xs font-mono font-normal text-rose-300/70">SOL</span>
            </span>
          </div>
        </section>

        {chainError && (
          <div
            role="status"
            className="bg-amber-950/30 border border-amber-500/30 text-amber-200 px-4 py-2.5 rounded-lg text-xs font-mono"
          >
            ⚠ RPC notice ({rpcUrl}): {chainError}. Showing sample fallback data.
          </div>
        )}

        {/* Navigation Tabs */}
        <div
          role="tablist"
          aria-label="Justice402 dashboard sections"
          className="flex flex-nowrap overflow-x-auto gap-4 border-b border-white/10"
        >
          {tabs.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`tab-${tab.id}`}
                aria-selected={selected}
                onClick={() => setActiveTab(tab.id)}
                className={`flex-none px-2 py-2.5 text-sm font-medium transition-colors whitespace-nowrap ${
                  selected ? "text-white" : "text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* TAB 0: LIVE PLAYGROUND */}
        <div
          role="tabpanel"
          aria-labelledby="tab-playground"
          hidden={activeTab !== "playground"}
        >
          {activeTab === "playground" && (
            <PlaygroundTab
              providers={mergedProviders}
              onRefresh={handleFullRefresh}
              onRunUpdate={handleRunUpdate}
              onGoToProviders={() => setActiveTab("providers")}
              onGoToDisputes={() => setActiveTab("disputes")}
              isLocalhostRpc={isLocalhostRpc}
            />
          )}
        </div>

        {/* TAB 1: REGISTER PROVIDER */}
        <div
          role="tabpanel"
          aria-labelledby="tab-register"
          hidden={activeTab !== "register"}
        >
          {activeTab === "register" && (
            <RegisterProviderTab
              onChainProviders={onChainProviders}
              onRefresh={handleFullRefresh}
              onGoToProviders={() => setActiveTab("providers")}
              isLocalhostRpc={isLocalhostRpc}
            />
          )}
        </div>

        {/* TAB 2: EXECUTION TIMELINE */}
        <div
          role="tabpanel"
          aria-labelledby="tab-timeline"
          hidden={activeTab !== "timeline"}
        >
          {activeTab === "timeline" && (
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
              <div className="lg:col-span-8 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                  <p className="text-xs font-mono text-zinc-400">
                    {isUsingFallback
                      ? `Trace source: ${demoData.network} Verified Proof · ${new Date(demoData.executedAt).toLocaleString()} (run Live Playground to trace your session)`
                      : `Trace source: ${demoData.network} · ${new Date(demoData.executedAt).toLocaleString()}`}
                  </p>
                  <span className="text-xs font-mono text-emerald-300">
                    {isUsingFallback ? "✓ Verified Devnet Proof" : "✓ Live Session Trace"}
                  </span>
                </div>

                <div className="divide-y divide-white/10 bg-zinc-900/40 border border-white/10 rounded-xl">
                  {demoData.steps.map((s: StepRecord) => (
                    <div key={s.step} className="p-5 sm:p-6">
                      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-1.5">
                        <div className="flex items-baseline gap-3">
                          <span className="font-mono text-xs text-zinc-500">
                            {String(s.step).padStart(2, "0")}
                          </span>
                          <h3 className="font-display text-base font-semibold text-white">
                            {s.title}
                          </h3>
                        </div>
                        <span
                          className={`font-mono text-xs ${
                            s.status === "VIOLATION_DETECTED" ? "text-rose-300" : "text-emerald-300"
                          }`}
                        >
                          {s.status === "VIOLATION_DETECTED" ? "✕ VIOLATION" : `✓ ${s.status}`}
                        </span>
                      </div>

                      <p className="text-sm text-zinc-400 mb-4 pl-7 leading-relaxed">
                        {s.description}
                      </p>

                      {s.details && (
                        <dl className="pl-7 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2 text-xs font-mono mb-3">
                          {Object.entries(s.details).map(([k, v]) => (
                            <div
                              key={k}
                              className="flex items-baseline justify-between gap-3 py-1 border-b border-white/[0.05]"
                            >
                              <dt className="text-zinc-500 shrink-0">{k}</dt>
                              <dd
                                className="text-zinc-200 truncate text-right"
                                title={typeof v === "object" ? JSON.stringify(v) : String(v)}
                              >
                                {typeof v === "object" ? JSON.stringify(v) : String(v)}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}

                      {s.txSignature && (
                        <div className="pl-7 flex flex-wrap items-center justify-between gap-2 pt-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs font-mono">
                            <span className="text-zinc-500">Tx:</span>
                            <a
                              href={explorerTxUrl(s.txSignature, s.explorerUrl)}
                              target="_blank"
                              rel="noreferrer"
                              className="text-emerald-300 hover:underline break-all"
                            >
                              {s.txSignature.slice(0, 20)}…{s.txSignature.slice(-12)} ↗
                            </a>
                          </div>
                          <CopyButton value={s.txSignature} label="transaction signature" />
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>

              <aside className="lg:col-span-4 space-y-4 lg:sticky lg:top-6">
                <div className="bg-zinc-900/50 border border-white/10 rounded-xl p-5 space-y-4">
                  <h2 className="font-display text-sm font-semibold text-white">
                    Cluster & Program State
                  </h2>
                  <dl className="space-y-2.5 text-xs font-mono">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-zinc-500">RPC Endpoint</dt>
                      <dd className="text-zinc-200 truncate">{rpcUrl}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-zinc-500">Program ID</dt>
                      <dd className="flex items-center gap-1.5 text-zinc-200">
                        <span>{programIdStr.slice(0, 6)}…{programIdStr.slice(-4)}</span>
                        <CopyButton value={programIdStr} label="program ID" />
                      </dd>
                    </div>
                    {demoData.buyer && (
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-zinc-500">Last Buyer</dt>
                        <dd className="flex items-center gap-1.5 text-zinc-200">
                          <span>{demoData.buyer.slice(0, 6)}…{demoData.buyer.slice(-4)}</span>
                          <CopyButton value={demoData.buyer} label="buyer wallet" />
                        </dd>
                      </div>
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-zinc-500">Receipt Format</dt>
                      <dd className="text-zinc-200">249 bytes (Ed25519)</dd>
                    </div>
                  </dl>
                </div>

                <div className="bg-zinc-900/50 border border-white/10 rounded-xl p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="font-display text-sm font-semibold text-white">
                      Provider API Health
                    </h2>
                    <span
                      className={`text-xs font-mono ${
                        providerHealth ? "text-emerald-300" : "text-zinc-500"
                      }`}
                    >
                      {providerHealth ? "● Online" : "○ Offline"}
                    </span>
                  </div>
                  {providerHealth ? (
                    <dl className="space-y-2 text-xs font-mono">
                      <div className="flex items-center justify-between gap-2">
                        <dt className="text-zinc-500">Endpoint</dt>
                        <dd className="text-zinc-200 truncate">{DEFAULT_PROVIDER_URL}</dd>
                      </div>
                      {providerHealth.provider && (
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-zinc-500">Signer</dt>
                          <dd className="text-zinc-200">
                            {providerHealth.provider.slice(0, 6)}…{providerHealth.provider.slice(-4)}
                          </dd>
                        </div>
                      )}
                      {providerHealth.specHash && (
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-zinc-500">Spec Hash</dt>
                          <dd className="text-zinc-300">
                            {providerHealth.specHash.slice(0, 12)}…
                          </dd>
                        </div>
                      )}
                    </dl>
                  ) : (
                    <div className="space-y-2.5">
                      <p className="text-xs text-zinc-400 leading-relaxed">
                        {apiStatus === "checking"
                          ? `Connecting to ${DEFAULT_PROVIDER_URL}/health (free-tier instances can take ~30s on cold start)…`
                          : `Unable to reach ${DEFAULT_PROVIDER_URL}/health. If waking from sleep or using Brave Shields, allow the request and retry.`}
                      </p>
                      <button
                        type="button"
                        onClick={refreshHealthAndRegistry}
                        className="px-2.5 py-1 rounded bg-zinc-800 hover:bg-zinc-700 border border-white/10 text-[11px] font-mono text-zinc-200 transition-colors"
                      >
                        ↻ Retry API Health
                      </button>
                    </div>
                  )}
                </div>
              </aside>
            </section>
          )}
        </div>

        {/* TAB 3: PROVIDERS (Public + Top Up Bond + Under-Bonded Badges) */}
        <div
          role="tabpanel"
          aria-labelledby="tab-providers"
          hidden={activeTab !== "providers"}
        >
          {activeTab === "providers" && (
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-1">
                <p className="text-xs font-mono text-zinc-400">
                  Registered provider bonds and immutable <code className="text-zinc-200">spec_hash</code> track records
                </p>
                <div className="flex items-center gap-3">
                  <span
                    className={`text-xs font-mono ${
                      hasLiveProviders ? "text-emerald-300" : "text-amber-300"
                    }`}
                  >
                    {hasLiveProviders ? `✓ Live RPC (${onChainProviders.length})` : "⚠ Sample Data"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setActiveTab("register")}
                    className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-mono font-medium transition-colors"
                  >
                    + Register Provider
                  </button>
                </div>
              </div>

              {hasLiveProviders ? (
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                  {onChainProviders.map((p) => {
                    const meta = mergedProviders.find((m) => m.wallet === p.wallet);
                    const avail = availableBondSol(p);
                    const insured = isProviderInsured(p);
                    const isSlashed = p.disputesBuyerWon > 0 || p.totalSlashedSol > 0;
                    const isOwner = connected && publicKey?.toBase58() === p.wallet;

                    return (
                      <div
                        key={p.pda}
                        className="bg-zinc-900/40 border border-white/10 rounded-xl p-5 sm:p-6 space-y-4"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <span className="font-display text-sm font-semibold text-white truncate">
                                  {meta?.name || `Provider ${p.wallet.slice(0, 6)}…`}
                                </span>
                                {isOwner && (
                                  <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                                    Your Wallet
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-xs text-zinc-400 truncate mt-0.5">
                                {p.wallet}
                              </div>
                              <div className="font-mono text-[11px] text-zinc-500 mt-0.5 truncate">
                                PDA: {p.pda}
                              </div>
                            </div>
                            <CopyButton value={p.wallet} label="provider wallet" />
                          </div>

                          <span
                            className={`text-xs font-mono px-2 py-0.5 rounded border shrink-0 ${
                              insured
                                ? "text-emerald-300 border-emerald-500/30 bg-emerald-500/10"
                                : "text-amber-300 border-amber-500/30 bg-amber-500/10"
                            }`}
                          >
                            {insured ? "✓ Active / Insured" : "⚠ Under-Bonded (Needs Top-Up)"}
                          </span>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 text-xs font-mono pt-3 border-t border-white/[0.06]">
                          <div>
                            <span className="text-zinc-500 block mb-0.5">Available / Staked</span>
                            <span className="text-white font-medium text-sm tabular-nums">
                              {avail.toFixed(4)} / {p.bondSol.toFixed(4)} SOL
                            </span>
                          </div>
                          <div>
                            <span className="text-zinc-500 block mb-0.5">Locked / Open</span>
                            <span className="text-zinc-200 font-medium text-sm tabular-nums">
                              {p.lockedSol.toFixed(4)} SOL ({p.openDisputes})
                            </span>
                          </div>
                          <div>
                            <span className="text-zinc-500 block mb-0.5">Slashed</span>
                            <span
                              className={`font-medium text-sm tabular-nums ${
                                isSlashed ? "text-rose-300" : "text-emerald-300"
                              }`}
                            >
                              {p.disputesBuyerWon} ({p.totalSlashedSol.toFixed(4)} SOL)
                            </span>
                          </div>
                          <div>
                            <span className="text-zinc-500 block mb-0.5">Spec Hash</span>
                            <span className="text-zinc-300 truncate block">
                              {p.specHashHex.slice(0, 12)}…
                            </span>
                          </div>
                        </div>

                        {isOwner && (
                          <div className="pt-3 border-t border-white/[0.06] flex flex-wrap items-center gap-2">
                            <label
                              htmlFor={`topup-${p.wallet}`}
                              className="text-xs font-mono text-zinc-400"
                            >
                              Top Up Bond:
                            </label>
                            <input
                              id={`topup-${p.wallet}`}
                              type="number"
                              step="0.01"
                              min="0.001"
                              value={topUpAmounts[p.wallet] ?? "0.05"}
                              onChange={(e) =>
                                setTopUpAmounts((prev) => ({
                                  ...prev,
                                  [p.wallet]: e.target.value,
                                }))
                              }
                              className="w-24 px-2.5 py-1 rounded bg-zinc-950 border border-white/10 text-xs font-mono text-white"
                            />
                            <span className="text-xs font-mono text-zinc-500">SOL</span>
                            <button
                              type="button"
                              onClick={() => handleTopUpBond(p.wallet)}
                              disabled={topUpLoadingWallet === p.wallet}
                              className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-mono font-medium transition-colors disabled:opacity-50"
                            >
                              {topUpLoadingWallet === p.wallet ? "Topping up…" : "+ Top Up Bond"}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-xs font-mono text-zinc-400 p-6 bg-zinc-900/40 border border-white/10 rounded-xl">
                  Connect to Solana Devnet or click Refresh to inspect live registered providers.
                </div>
              )}
            </section>
          )}
        </div>

        {/* TAB 4: DISPUTES */}
        <div
          role="tabpanel"
          aria-labelledby="tab-disputes"
          hidden={activeTab !== "disputes"}
        >
          {activeTab === "disputes" && (
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                <p className="text-xs font-mono text-zinc-400">
                  Community voting is open to connected wallets (excluding the dispute buyer &amp; provider) · Only the Arbiter (Arbiter tab) or the dispute Buyer (after 1 day minimum, by majority vote) can close an open dispute
                </p>
                <span
                  className={`text-xs font-mono ${
                    hasLiveDisputes ? "text-emerald-300" : "text-amber-300"
                  }`}
                >
                  {hasLiveDisputes ? `✓ Live RPC (${onChainDisputes.length})` : "⚠ Sample Data"}
                </span>
              </div>

              <div
                tabIndex={0}
                role="region"
                aria-labelledby={tableCaptionId}
                className="table-wrapper bg-zinc-900/40 border border-white/10 rounded-xl focus:outline-none focus:ring-2 focus:ring-emerald-400/50"
              >
                <table className="disputes-table w-full text-left text-xs sm:text-sm font-mono">
                  <caption id={tableCaptionId} className="sr-only">
                    On-chain disputes, community votes, and settlement payouts
                  </caption>
                  <thead className="bg-zinc-950/90 text-zinc-400 border-b border-white/10">
                    <tr>
                      <th scope="col" className="p-4 font-medium">Dispute PDA</th>
                      <th scope="col" className="p-4 font-medium">Claim / Deposit</th>
                      <th scope="col" className="p-4 font-medium">Community Votes</th>
                      <th scope="col" className="p-4 font-medium">Status</th>
                      <th scope="col" className="p-4 font-medium">Voting &amp; Close Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10">
                    {hasLiveDisputes ? (
                      onChainDisputes.map((d) => {
                        const tally = voteTallies[d.pda] || {
                          buyerVotes: 0,
                          providerVotes: 0,
                          totalVotes: 0,
                        };
                        const connectedAddr = publicKey?.toBase58() || "";
                        const isBuyer = Boolean(connectedAddr && connectedAddr === d.buyer);
                        const isParty = Boolean(
                          connectedAddr &&
                            (connectedAddr === d.buyer || connectedAddr === d.provider)
                        );
                        const unlockAt = d.openedAt + effectiveBuyerCloseWaitSec;
                        const remainingSec = Math.max(0, unlockAt - nowUnix);
                        const minWaitMet = remainingSec === 0;
                        const totalVotes = tally.buyerVotes + tally.providerVotes;
                        const buyerPct =
                          totalVotes > 0 ? Math.round((tally.buyerVotes / totalVotes) * 100) : 50;
                        const isTied =
                          totalVotes > 0 && tally.buyerVotes === tally.providerVotes;
                        const majorityLabel =
                          totalVotes === 0
                            ? "No votes yet"
                            : isTied
                            ? `Tied (${tally.buyerVotes}-${tally.providerVotes})`
                            : tally.buyerVotes > tally.providerVotes
                            ? `BuyerWins (${tally.buyerVotes}-${tally.providerVotes})`
                            : `ProviderWins (${tally.providerVotes}-${tally.buyerVotes})`;

                        return (
                          <tr key={d.pda} className="hover:bg-white/[0.02] transition-colors align-top">
                            <th scope="row" className="p-4 text-zinc-100 font-medium text-left">
                              <div className="flex items-center gap-2">
                                <a
                                  href={
                                    isLocalhostRpc
                                      ? `https://explorer.solana.com/address/${d.pda}?cluster=custom&customUrl=${encodeURIComponent("http://127.0.0.1:8899")}`
                                      : `https://explorer.solana.com/address/${d.pda}?cluster=devnet`
                                  }
                                  target="_blank"
                                  rel="noreferrer"
                                  className="hover:text-emerald-300 transition-colors"
                                >
                                  {d.pda.slice(0, 8)}…{d.pda.slice(-6)} ↗
                                </a>
                                <CopyButton value={d.pda} label="dispute PDA" />
                              </div>
                              <div className="text-[11px] font-normal text-zinc-500 mt-0.5">
                                Buyer: {d.buyer.slice(0, 6)}…{d.buyer.slice(-4)}
                              </div>
                              <div className="text-[11px] font-normal text-zinc-500">
                                Provider: {d.provider.slice(0, 6)}…{d.provider.slice(-4)}
                              </div>
                            </th>
                            <td className="p-4 tabular-nums text-zinc-300">
                              <div>{d.claimAmountSol.toFixed(4)} SOL claim</div>
                              <div className="text-[11px] text-zinc-500">
                                {d.depositAmountSol.toFixed(4)} SOL deposit
                              </div>
                            </td>
                            <td className="p-4 min-w-[180px]">
                              <div className="space-y-1.5">
                                <div className="flex items-center justify-between text-[11px]">
                                  <span className="text-emerald-300">
                                    Buyer: {tally.buyerVotes}
                                  </span>
                                  <span className="text-sky-300">
                                    Provider: {tally.providerVotes}
                                  </span>
                                </div>
                                <div className="w-full h-1.5 rounded-full bg-zinc-800 overflow-hidden flex">
                                  <div
                                    className="bg-emerald-500 h-full transition-all"
                                    style={{
                                      width: `${totalVotes === 0 ? 0 : buyerPct}%`,
                                    }}
                                  />
                                  <div
                                    className="bg-sky-500 h-full transition-all"
                                    style={{
                                      width: `${totalVotes === 0 ? 0 : 100 - buyerPct}%`,
                                    }}
                                  />
                                </div>
                                {tally.viewerVote && (
                                  <div className="text-[10px] text-zinc-400">
                                    Your vote:{" "}
                                    <span className="text-zinc-200 font-semibold">
                                      {tally.viewerVote === "buyer" ? "Buyer" : "Provider"}
                                    </span>
                                  </div>
                                )}
                              </div>
                            </td>
                            <td className="p-4">
                              <span
                                className={`text-xs ${
                                  d.status === "BuyerWins"
                                    ? "text-emerald-300"
                                    : d.status === "Open"
                                    ? "text-amber-300"
                                    : "text-zinc-300"
                                }`}
                              >
                                {d.status === "BuyerWins"
                                  ? "✓ BuyerWins"
                                  : d.status === "Open"
                                  ? "⧗ Open"
                                  : d.status}
                              </span>
                            </td>
                            <td className="p-4 text-white font-medium">
                              {d.status === "BuyerWins" || d.status === "TimedOut" ? (
                                `${(d.claimAmountSol + d.depositAmountSol).toFixed(4)} SOL (Claim + Deposit)`
                              ) : d.status === "Open" ? (
                                <div className="space-y-2">
                                  {isApiClusterMismatch ? (
                                    <div className="text-[11px] font-normal text-amber-300">
                                      Backend voting/buyer-close API targets Devnet. Switch cluster selector to Devnet.
                                    </div>
                                  ) : !connected ? (
                                    <div className="text-[11px] font-normal text-zinc-400">
                                      Connect another wallet to vote Buyer or Provider.
                                    </div>
                                  ) : isParty ? (
                                    <div className="text-[11px] font-normal text-zinc-400">
                                      {isBuyer
                                        ? "You raised this dispute (parties cannot self-vote)."
                                        : "You are the disputed provider (parties cannot self-vote)."}
                                    </div>
                                  ) : (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => handleCastVote(d.pda, "buyer")}
                                        disabled={votingKey !== null}
                                        className={`px-2.5 py-1 rounded text-xs font-mono transition-colors disabled:opacity-50 ${
                                          tally.viewerVote === "buyer"
                                            ? "bg-emerald-600 text-white"
                                            : "bg-emerald-600/20 hover:bg-emerald-600/35 text-emerald-300 border border-emerald-500/30"
                                        }`}
                                      >
                                        {votingKey === `${d.pda}:buyer`
                                          ? "Signing…"
                                          : "👍 Vote Buyer"}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => handleCastVote(d.pda, "provider")}
                                        disabled={votingKey !== null}
                                        className={`px-2.5 py-1 rounded text-xs font-mono transition-colors disabled:opacity-50 ${
                                          tally.viewerVote === "provider"
                                            ? "bg-sky-600 text-white"
                                            : "bg-sky-600/20 hover:bg-sky-600/35 text-sky-300 border border-sky-500/30"
                                        }`}
                                      >
                                        {votingKey === `${d.pda}:provider`
                                          ? "Signing…"
                                          : "👍 Vote Provider"}
                                      </button>
                                    </div>
                                  )}

                                  <div className="text-[11px] font-normal text-zinc-400">
                                    {minWaitMet
                                      ? `✓ 1-day minimum met · Majority: ${majorityLabel}`
                                      : `Buyer close unlocks in ${formatCountdown(remainingSec)} · Arbiter can settle anytime`}
                                  </div>

                                  {isBuyer && (
                                    <div className="flex flex-wrap items-center gap-2">
                                      <button
                                        type="button"
                                        onClick={() => handleBuyerCloseDispute(d)}
                                        disabled={
                                          isApiClusterMismatch ||
                                          closingPdas.has(d.pda) ||
                                          !minWaitMet ||
                                          totalVotes === 0 ||
                                          isTied
                                        }
                                        className="px-2.5 py-1 rounded bg-amber-600 hover:bg-amber-500 text-white text-xs font-mono transition-colors disabled:opacity-40"
                                      >
                                        {closingPdas.has(d.pda)
                                          ? "Signing Close…"
                                          : !minWaitMet
                                          ? `Close Locked (${formatCountdown(remainingSec)})`
                                          : totalVotes === 0
                                          ? "Close Needs Community Votes"
                                          : isTied
                                          ? "Close Locked (Vote Tied)"
                                          : `🗳 Close by Vote (${majorityLabel})`}
                                      </button>
                                      {minWaitMet &&
                                        totalVotes === 0 &&
                                        nowUnix >=
                                          d.openedAt + (onChainConfig?.resolveTimeoutSec || 86400) && (
                                          <button
                                            type="button"
                                            onClick={() => handleClaimTimeout(d)}
                                            disabled={claimingPdas.has(d.pda)}
                                            className="px-2.5 py-1 rounded bg-zinc-700 hover:bg-zinc-600 text-zinc-100 text-xs font-mono transition-colors disabled:opacity-50"
                                          >
                                            {claimingPdas.has(d.pda)
                                              ? "Claiming…"
                                              : "⏱ Claim Timeout Refund (No Votes)"}
                                          </button>
                                        )}
                                    </div>
                                  )}
                                </div>
                              ) : (
                                "0.0000 SOL (Deposit Forfeited)"
                              )}
                            </td>
                          </tr>
                        );
                      })
                    ) : (
                      <tr>
                        <th scope="row" className="p-4 text-zinc-100 font-medium text-left">
                          8vKYbW2Qo…jf98M (Sample)
                        </th>
                        <td className="p-4 text-zinc-300">0.0100 / 0.0100 SOL</td>
                        <td className="p-4 text-zinc-300">Buyer 3 · Provider 0</td>
                        <td className="p-4 text-emerald-300">✓ BuyerWins</td>
                        <td className="p-4 text-white font-medium">
                          0.0200 SOL (Claim + Deposit)
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </div>

        {/* TAB 5: PASSWORD-GATED ARBITER PORTAL */}
        <div
          role="tabpanel"
          aria-labelledby="tab-arbiter"
          hidden={activeTab !== "arbiter"}
        >
          {activeTab === "arbiter" && (
            <ArbiterTab
              disputes={onChainDisputes}
              voteTallies={voteTallies}
              minBuyerCloseWaitSec={minBuyerCloseWaitSec}
              onChainConfig={onChainConfig}
              onRefresh={handleFullRefresh}
              onRunUpdate={handleRunUpdate}
              isLocalhostRpc={isLocalhostRpc}
            />
          )}
        </div>

        {/* TAB 6: ARCHITECTURE */}
        <div
          role="tabpanel"
          aria-labelledby="tab-architecture"
          hidden={activeTab !== "architecture"}
        >
          {activeTab === "architecture" && (
            <section className="bg-zinc-900/40 border border-white/10 rounded-xl p-6 lg:p-8 space-y-6 text-sm text-zinc-300">
              <div>
                <h2 className="font-display text-lg font-semibold text-white mb-2">
                  Why Justice402 is Insurance, Not Escrow
                </h2>
                <p className="leading-relaxed text-zinc-400 max-w-3xl">
                  Traditional API escrow locks funds during HTTP execution, adding latency and custody risk. Justice402 preserves instant x402 V2 settlement: buyers pay directly, and providers back their service guarantees with an on-chain SOL bond.
                </p>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-6 pt-5 border-t border-white/10">
                <div>
                  <h3 className="font-display font-medium text-white mb-1.5">
                    Provider-Signed Receipts
                  </h3>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    249-byte Ed25519 receipts commit to the request, response, price, spec hash, and timestamp.
                  </p>
                </div>
                <div>
                  <h3 className="font-display font-medium text-white mb-1.5">
                    Deterministic Spec Audits
                  </h3>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    JSON Schema, numeric ranges, and freshness rules are checked against the on-chain{" "}
                    <code className="font-mono text-zinc-200">spec_hash</code>.
                  </p>
                </div>
                <div>
                  <h3 className="font-display font-medium text-white mb-1.5">
                    Human Arbiter & Timeout
                  </h3>
                  <p className="text-xs text-zinc-400 leading-relaxed">
                    An arbiter reviews evidence against the committed spec before signing rulings; permissionless timeouts protect buyers if the arbiter stalls.
                  </p>
                </div>
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}

export default function DashboardPage() {
  const [rpcUrl, setRpcUrl] = useState<string>(DEFAULT_RPC_URL);

  useEffect(() => {
    if (
      typeof window !== "undefined" &&
      !process.env.NEXT_PUBLIC_SOLANA_RPC_URL &&
      (window.location.hostname === "localhost" ||
        window.location.hostname === "127.0.0.1")
    ) {
      setRpcUrl("http://127.0.0.1:8899");
    }
  }, []);

  return (
    <WalletProvider rpcUrl={rpcUrl}>
      <ToastProvider>
        <DashboardInner rpcUrl={rpcUrl} setRpcUrl={setRpcUrl} />
      </ToastProvider>
    </WalletProvider>
  );
}
