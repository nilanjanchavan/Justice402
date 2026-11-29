"use client";

import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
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
import { HoverExpandDrawer, HoverTopicBadge } from "../components/HoverPeek";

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
  const [searchQuery, setSearchQuery] = useState<string>("");

  const { publicKey, connected, sendTransaction, signMessage, signTransaction } = useWallet();
  const { connection } = useConnection();
  const { toast } = useToast();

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
  const isSampleFallback = !hasLiveProviders && Boolean(chainError);

  const totalStakedSol = hasLiveProviders
    ? onChainProviders.reduce((acc, p) => acc + p.bondSol, 0)
    : isSampleFallback
    ? 0.15
    : 0;
  const totalAvailSol = hasLiveProviders
    ? onChainProviders.reduce((acc, p) => acc + availableBondSol(p), 0)
    : isSampleFallback
    ? 0.15
    : 0;
  const totalSlashedSol = hasLiveProviders
    ? onChainProviders.reduce((acc, p) => acc + p.totalSlashedSol, 0)
    : isSampleFallback
    ? 0.01
    : 0;
  const providerCount = hasLiveProviders
    ? onChainProviders.length
    : isSampleFallback
    ? 3
    : 0;
  const insuredCount = hasLiveProviders
    ? onChainProviders.filter((p) => isProviderInsured(p)).length
    : isSampleFallback
    ? 3
    : 0;
  const insuredPct = providerCount > 0 ? Math.round((insuredCount / providerCount) * 100) : 0;
  const coveragePillLabel =
    chainLoading && !hasLiveProviders
      ? "Syncing"
      : isSampleFallback
      ? "Sample Data"
      : providerCount === 0
      ? "0 Providers"
      : `${insuredPct}% Insured`;
  const disputeCount = hasLiveDisputes
    ? onChainDisputes.length
    : chainError
    ? 1
    : 0;
  const openDisputeCount = onChainDisputes.filter((d) => d.status === "Open").length;

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredProviders = useMemo(() => {
    if (!normalizedQuery) return onChainProviders;
    return onChainProviders.filter((p) => {
      const meta = mergedProviders.find((m) => m.wallet === p.wallet);
      return (
        p.wallet.toLowerCase().includes(normalizedQuery) ||
        p.pda.toLowerCase().includes(normalizedQuery) ||
        (meta?.name || "").toLowerCase().includes(normalizedQuery)
      );
    });
  }, [onChainProviders, mergedProviders, normalizedQuery]);

  const filteredDisputes = useMemo(() => {
    if (!normalizedQuery) return onChainDisputes;
    return onChainDisputes.filter(
      (d) =>
        d.pda.toLowerCase().includes(normalizedQuery) ||
        d.buyer.toLowerCase().includes(normalizedQuery) ||
        d.provider.toLowerCase().includes(normalizedQuery) ||
        d.status.toLowerCase().includes(normalizedQuery)
    );
  }, [onChainDisputes, normalizedQuery]);

  type DashboardTabId =
    | "playground"
    | "register"
    | "timeline"
    | "providers"
    | "disputes"
    | "arbiter"
    | "architecture";

  const tabs: Array<{ id: DashboardTabId; label: string; count?: string }> = [
    { id: "playground", label: "Playground" },
    {
      id: "providers",
      label: "Providers",
      count: hasLiveProviders ? String(onChainProviders.length) : undefined,
    },
    { id: "register", label: "Register" },
    {
      id: "disputes",
      label: "Disputes",
      count: hasLiveDisputes ? String(onChainDisputes.length) : undefined,
    },
    { id: "timeline", label: "Timeline" },
    { id: "architecture", label: "Architecture" },
    {
      id: "arbiter",
      label: "Arbiter",
      count: openDisputeCount > 0 ? String(openDisputeCount) : undefined,
    },
  ];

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
    <div className="min-h-screen w-full bg-black text-zinc-100 flex flex-col">
      {/* EDITORIAL NOIR HEADER */}
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-black/95 backdrop-blur-md">
        <div className="max-w-[1380px] mx-auto px-4 sm:px-6 lg:px-8 min-h-16 py-2.5 sm:py-0 sm:h-16 flex flex-wrap sm:flex-nowrap items-center justify-between gap-x-4 gap-y-2.5">
          {/* Left Wordmark & Cluster Tag */}
          <div className="flex items-center gap-3.5 min-w-0">
            <div className="w-7 h-7 rounded-[4px] bg-white text-black flex items-center justify-center font-mono text-[11px] font-bold tracking-tighter shrink-0">
              J4
            </div>
            <div className="flex items-baseline gap-2.5 min-w-0">
              <span className="font-display text-sm sm:text-base font-medium tracking-[-0.02em] text-white whitespace-nowrap">
                Justice402
              </span>
              <span className="hidden md:inline text-[10px] font-mono uppercase tracking-[0.16em] text-zinc-500">
                x402 Bond Clearing
              </span>
            </div>
          </div>

          {/* Right Utility Strip */}
          <div className="flex flex-wrap sm:flex-nowrap items-center justify-between sm:justify-end gap-2 sm:gap-3 text-xs font-mono w-full sm:w-auto">
            {/* Search Input (always accessible + clear control) */}
            <div className="relative flex items-center flex-1 min-w-[130px] sm:flex-initial">
              <label htmlFor="dashboard-search" className="sr-only">
                Search providers or disputes
              </label>
              <input
                id="dashboard-search"
                type="search"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter wallet or PDA"
                className="w-full sm:w-44 lg:w-52 pr-7 px-3 py-1.5 rounded-[4px] bg-[#060608] border border-white/[0.1] text-xs text-zinc-200 placeholder-zinc-600 focus:outline-none focus:border-white/40 transition-colors"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  aria-label="Clear search filter"
                  className="absolute right-2 text-zinc-400 hover:text-white text-[11px]"
                >
                  ×
                </button>
              )}
            </div>

            {/* Cluster Switcher */}
            <div className="hidden sm:inline-flex items-center border border-white/[0.1] rounded-[4px] bg-[#060608] p-0.5">
              <button
                type="button"
                onClick={() => handleClusterSwitch("http://127.0.0.1:8899")}
                className={`px-2.5 py-1 rounded-[3px] text-[11px] transition-colors ${
                  isLocalhostRpc
                    ? "bg-white text-black font-medium"
                    : "text-zinc-500 hover:text-zinc-200"
                }`}
              >
                Local
              </button>
              <button
                type="button"
                onClick={() => handleClusterSwitch("https://api.devnet.solana.com")}
                className={`px-2.5 py-1 rounded-[3px] text-[11px] transition-colors ${
                  !isLocalhostRpc
                    ? "bg-white text-black font-medium"
                    : "text-zinc-500 hover:text-zinc-200"
                }`}
              >
                Devnet
              </button>
            </div>

            {/* API Health Hover Inspector */}
            <HoverTopicBadge
              label={
                apiStatus === "online"
                  ? "API Online"
                  : apiStatus === "checking"
                  ? "Syncing"
                  : "API Offline"
              }
              badgeClassName={
                apiStatus === "online"
                  ? "text-zinc-200 border-white/15"
                  : apiStatus === "checking"
                  ? "text-amber-300 border-amber-500/30"
                  : "text-zinc-500 border-white/10"
              }
              title="Provider & Voting API Status"
              align="right"
            >
              <div className="font-mono text-[11px] space-y-1.5">
                <div className="text-zinc-400 truncate">URL: {DEFAULT_PROVIDER_URL}</div>
                {providerHealth?.provider && (
                  <div className="text-zinc-200 truncate">
                    Signer: {providerHealth.provider.slice(0, 8)}...{providerHealth.provider.slice(-6)}
                  </div>
                )}
                <a
                  href={
                    isLocalhostRpc
                      ? `https://explorer.solana.com/address/${programIdStr}?cluster=custom&customUrl=${encodeURIComponent("http://127.0.0.1:8899")}`
                      : `https://explorer.solana.com/address/${programIdStr}?cluster=devnet`
                  }
                  target="_blank"
                  rel="noreferrer"
                  className="inline-block text-white hover:underline pt-0.5"
                >
                  Program {programIdStr.slice(0, 6)}...{programIdStr.slice(-4)} -&gt;
                </a>
              </div>
            </HoverTopicBadge>

            <button
              type="button"
              onClick={handleFullRefresh}
              className="px-2.5 py-1.5 rounded-[4px] border border-white/[0.1] bg-[#060608] hover:border-white/30 text-[11px] text-zinc-300 hover:text-white transition-colors"
              title="Refresh on-chain accounts"
            >
              {chainLoading ? "Sync" : "Refresh"}
            </button>

            <WalletButton />
          </div>
        </div>

        {/* HORIZONTAL HAIRLINE TAB RAIL */}
        <div className="max-w-[1380px] mx-auto px-4 sm:px-6 lg:px-8 border-t border-white/[0.06] flex items-center justify-between gap-4 overflow-x-auto">
          <nav
            role="tablist"
            aria-label="Justice402 dashboard sections"
            className="flex items-center gap-6"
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
                  className="noir-tab py-3 text-xs font-mono tracking-wide whitespace-nowrap flex items-center gap-2"
                >
                  <span>{tab.label}</span>
                  {tab.count && (
                    <span className="text-[10px] text-zinc-500 tabular-nums">
                      {tab.count}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Compact mobile cluster switcher */}
          <div className="sm:hidden flex items-center gap-1 text-[10px] font-mono shrink-0">
            <button
              type="button"
              onClick={() => handleClusterSwitch("http://127.0.0.1:8899")}
              className={isLocalhostRpc ? "text-white underline" : "text-zinc-500"}
            >
              Local
            </button>
            <span className="text-zinc-700">/</span>
            <button
              type="button"
              onClick={() => handleClusterSwitch("https://api.devnet.solana.com")}
              className={!isLocalhostRpc ? "text-white underline" : "text-zinc-500"}
            >
              Devnet
            </button>
          </div>
        </div>
      </header>

      {/* MAIN WORKSPACE */}
      <main className="flex-1 w-full max-w-[1380px] mx-auto px-4 sm:px-6 lg:px-8 py-7 sm:py-9 space-y-8">
        {/* ARCHITECTURAL HEADER + 4-CELL HAIRLINE TELEMETRY MATRIX */}
        <section aria-label="Protocol telemetry" className="space-y-5">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-[10px] font-mono uppercase tracking-[0.18em] text-zinc-500">
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    apiStatus === "online" ? "bg-emerald-400" : "bg-amber-400"
                  }`}
                  aria-hidden="true"
                />
                <span>{isLocalhostRpc ? "Solana Localnet" : "Solana Devnet"}</span>
                <span className="text-zinc-700">/</span>
                <span>{coveragePillLabel}</span>
              </div>
              <h1 className="font-display text-2xl sm:text-3xl font-medium tracking-[-0.03em] text-white">
                {tabs.find((t) => t.id === activeTab)?.label || "Protocol Overview"}
              </h1>
            </div>

            <div className="flex items-center gap-2.5 text-xs font-mono">
              <button
                type="button"
                onClick={() => setActiveTab("register")}
                className="px-4 py-2 rounded-[4px] bg-white text-black hover:bg-zinc-200 font-medium transition-colors"
              >
                + Register Provider
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("disputes")}
                className="px-4 py-2 rounded-[4px] border border-white/[0.14] text-zinc-300 hover:text-white hover:border-white/35 transition-colors"
              >
                Disputes ({openDisputeCount})
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-px bg-white/[0.08] border border-white/[0.08] rounded-md">
            {/* Cell 1: Bond Coverage */}
            <div className="bg-[#050507] p-5 flex flex-col justify-between gap-3 rounded-t-md sm:rounded-tr-none lg:rounded-bl-md">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-mono uppercase tracking-[0.16em] text-zinc-500">
                  Bond Coverage
                </span>
                <HoverTopicBadge label="Vault Rules" title="On-Chain Bond Mechanics" align="left">
                  <p>
                    Providers stake SOL into the shared vault PDA. Available bond equals{" "}
                    <code className="text-white">staked - locked</code>.
                  </p>
                  <p className="text-[11px] font-mono text-zinc-400">
                    Min Insured Threshold: 0.0100 SOL
                  </p>
                </HoverTopicBadge>
              </div>
              <div className="font-display text-2xl sm:text-[28px] font-medium text-white tabular-nums tracking-[-0.02em]">
                {chainLoading && !hasLiveProviders ? "--" : totalStakedSol.toFixed(4)}
                <span className="text-xs font-mono font-normal text-zinc-500 ml-1.5">SOL</span>
              </div>
              <div className="text-[11px] font-mono text-zinc-500 tabular-nums">
                {totalAvailSol.toFixed(4)} SOL unlocked
              </div>
            </div>

            {/* Cell 2: Providers */}
            <div className="bg-[#050507] p-5 flex flex-col justify-between gap-3 sm:rounded-tr-md lg:rounded-tr-none">
              <span className="text-[10px] font-mono uppercase tracking-[0.16em] text-zinc-500">
                Registered Providers
              </span>
              <div className="font-display text-2xl sm:text-[28px] font-medium text-white tabular-nums tracking-[-0.02em]">
                {chainLoading && !hasLiveProviders ? "--" : providerCount}
                <span className="text-xs font-mono font-normal text-zinc-500 ml-2">
                  {insuredCount} insured
                </span>
              </div>
              <div className="text-[11px] font-mono text-zinc-500">
                {isSampleFallback ? "Fallback metrics" : "Verified on-chain PDAs"}
              </div>
            </div>

            {/* Cell 3: Slashed */}
            <div className="bg-[#050507] p-5 flex flex-col justify-between gap-3 sm:rounded-bl-md lg:rounded-bl-none">
              <span className="text-[10px] font-mono uppercase tracking-[0.16em] text-zinc-500">
                Total Bond Slashed
              </span>
              <div className="font-display text-2xl sm:text-[28px] font-medium text-white tabular-nums tracking-[-0.02em]">
                {chainLoading && !hasLiveProviders ? "--" : totalSlashedSol.toFixed(4)}
                <span className="text-xs font-mono font-normal text-zinc-500 ml-1.5">SOL</span>
              </div>
              <div className="text-[11px] font-mono text-zinc-500">
                Transferred to winning buyers
              </div>
            </div>

            {/* Cell 4: Disputes & Governance */}
            <div className="bg-[#050507] p-5 flex flex-col justify-between gap-3 rounded-b-md sm:rounded-bl-none lg:rounded-tr-md">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-mono uppercase tracking-[0.16em] text-zinc-500">
                  Open Disputes
                </span>
                <HoverTopicBadge
                  label="1d Lock Rule"
                  title="Community Voting & Arbiter Rules"
                  align="right"
                >
                  Anyone except buyer or provider can vote on open disputes. Only the Arbiter (anytime) or Buyer (after 1 day minimum by majority vote) can settle.
                </HoverTopicBadge>
              </div>
              <div className="font-display text-2xl sm:text-[28px] font-medium text-white tabular-nums tracking-[-0.02em]">
                {chainLoading && !hasLiveDisputes ? "--" : openDisputeCount}
                <span className="text-xs font-mono font-normal text-zinc-500 ml-2">
                  / {disputeCount} total
                </span>
              </div>
              <div className="text-[11px] font-mono text-zinc-500">
                Window {onChainConfig?.disputeWindowSec ?? 300}s · Buyer lock 24h
              </div>
            </div>
          </div>
        </section>

        {chainError && (
          <div
            role="status"
            className="border border-amber-500/35 bg-[#090805] text-amber-200 px-4 py-3 rounded-md text-xs font-mono"
          >
            RPC notice ({rpcUrl}): {chainError}. Showing sample fallback data.
          </div>
        )}

        {/* TAB 0: LIVE PLAYGROUND */}
        <div role="tabpanel" aria-labelledby="tab-playground" hidden={activeTab !== "playground"}>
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
        <div role="tabpanel" aria-labelledby="tab-register" hidden={activeTab !== "register"}>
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
        <div role="tabpanel" aria-labelledby="tab-timeline" hidden={activeTab !== "timeline"}>
          {activeTab === "timeline" && (
            <section className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
              <div className="lg:col-span-8 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-white/[0.07]">
                  <span className="text-[11px] font-mono uppercase tracking-[0.14em] text-zinc-500">
                    {isUsingFallback ? "Verified Devnet Execution Proof" : "Live Session Trace"}
                  </span>
                  <span className="text-xs font-mono text-zinc-300">{demoData.network}</span>
                </div>

                <div className="space-y-2.5">
                  {demoData.steps.map((s: StepRecord) => (
                    <article
                      key={s.step}
                      tabIndex={0}
                      className="noir-panel rounded-md p-4 sm:p-5"
                    >
                      <header className="flex items-center justify-between gap-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <span className="font-mono text-[11px] text-zinc-500 tabular-nums shrink-0">
                            {String(s.step).padStart(2, "0")}
                          </span>
                          <h3 className="font-display text-sm sm:text-base font-medium text-white truncate">
                            {s.title}
                          </h3>
                        </div>
                        <span
                          className={`font-mono text-[11px] shrink-0 ${
                            s.status === "VIOLATION_DETECTED" ? "text-rose-400" : "text-zinc-300"
                          }`}
                        >
                          {s.status === "VIOLATION_DETECTED" ? "VIOLATION" : s.status}
                        </span>
                      </header>

                      <HoverExpandDrawer>
                        <div className="pt-3.5 mt-3.5 border-t border-white/[0.07] space-y-3">
                          <p className="text-xs text-zinc-400 leading-relaxed">{s.description}</p>
                          {s.details && (
                            <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-xs font-mono">
                              {Object.entries(s.details).map(([k, v]) => (
                                <div
                                  key={k}
                                  className="flex items-baseline justify-between gap-3 py-1 border-b border-white/[0.05]"
                                >
                                  <dt className="text-zinc-500 shrink-0">{k}</dt>
                                  <dd className="text-zinc-200 truncate text-right">
                                    {typeof v === "object" ? JSON.stringify(v) : String(v)}
                                  </dd>
                                </div>
                              ))}
                            </dl>
                          )}
                          {s.txSignature && (
                            <div className="flex items-center justify-between gap-2 text-xs font-mono">
                              <a
                                href={explorerTxUrl(s.txSignature, s.explorerUrl)}
                                target="_blank"
                                rel="noreferrer"
                                className="text-zinc-200 hover:text-white hover:underline truncate"
                              >
                                Tx {s.txSignature.slice(0, 14)}...{s.txSignature.slice(-10)} -&gt;
                              </a>
                              <CopyButton value={s.txSignature} label="transaction signature" />
                            </div>
                          )}
                        </div>
                      </HoverExpandDrawer>
                    </article>
                  ))}
                </div>
              </div>

              <aside className="lg:col-span-4 space-y-4">
                <article className="noir-panel rounded-md p-5 space-y-3.5">
                  <h2 className="text-[11px] font-mono uppercase tracking-[0.16em] text-zinc-400">
                    Cluster Snapshot
                  </h2>
                  <dl className="space-y-2.5 text-xs font-mono">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-zinc-500">Program</dt>
                      <dd className="flex items-center gap-1.5 text-zinc-200">
                        <span>{programIdStr.slice(0, 6)}...{programIdStr.slice(-4)}</span>
                        <CopyButton value={programIdStr} label="program ID" />
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-zinc-500">Receipt Format</dt>
                      <dd className="text-zinc-200">249B Ed25519</dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-zinc-500">API Health</dt>
                      <dd className={providerHealth ? "text-emerald-400" : "text-zinc-400"}>
                        {providerHealth ? "Online" : "Pending"}
                      </dd>
                    </div>
                  </dl>
                </article>
              </aside>
            </section>
          )}
        </div>

        {/* TAB 3: PROVIDERS */}
        <div role="tabpanel" aria-labelledby="tab-providers" hidden={activeTab !== "providers"}>
          {activeTab === "providers" && (
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-1 border-b border-white/[0.07]">
                <p className="text-[11px] font-mono uppercase tracking-[0.14em] text-zinc-500">
                  On-Chain Bond Pools
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab("register")}
                  className="px-3.5 py-1.5 rounded-[4px] bg-white hover:bg-zinc-200 text-black text-xs font-mono font-medium transition-colors"
                >
                  + Register Provider
                </button>
              </div>

              {filteredProviders.length > 0 ? (
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-3.5">
                  {filteredProviders.map((p) => {
                    const meta = mergedProviders.find((m) => m.wallet === p.wallet);
                    const avail = availableBondSol(p);
                    const insured = isProviderInsured(p);
                    const isSlashed = p.disputesBuyerWon > 0 || p.totalSlashedSol > 0;
                    const isOwner = connected && publicKey?.toBase58() === p.wallet;
                    const coverageRatio =
                      p.bondSol > 0 ? Math.min(100, Math.round((avail / p.bondSol) * 100)) : 0;

                    return (
                      <article
                        key={p.pda}
                        tabIndex={0}
                        className="noir-panel rounded-md p-5 space-y-4"
                      >
                        <header className="flex items-center justify-between gap-3">
                          <div className="flex items-center gap-3 min-w-0">
                            <div className="w-8 h-8 rounded-[4px] border border-white/[0.14] bg-black flex items-center justify-center font-mono text-[11px] text-zinc-200 shrink-0">
                              {(meta?.name || p.wallet).slice(0, 2).toUpperCase()}
                            </div>
                            <div className="min-w-0">
                              <div className="flex items-center gap-2">
                                <h3 className="font-display text-sm font-medium text-white truncate">
                                  {meta?.name || `Provider ${p.wallet.slice(0, 6)}...`}
                                </h3>
                                {isOwner && (
                                  <span className="text-[10px] font-mono uppercase tracking-wider px-1.5 py-0.5 rounded-[3px] border border-white/25 text-white">
                                    You
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-zinc-500">
                                {p.wallet.slice(0, 6)}...{p.wallet.slice(-4)}
                              </div>
                            </div>
                          </div>

                          <span
                            className={`text-[10px] font-mono uppercase tracking-wider px-2.5 py-0.5 rounded-[3px] border shrink-0 ${
                              insured
                                ? "text-emerald-300 border-emerald-500/35 bg-emerald-950/30"
                                : "text-amber-300 border-amber-500/35 bg-amber-950/30"
                            }`}
                          >
                            {insured ? "Insured" : "Under-Bonded"}
                          </span>
                        </header>

                        <div className="space-y-1.5 font-mono text-xs">
                          <div className="flex items-center justify-between text-zinc-500">
                            <span>Available Bond</span>
                            <span className="text-white tabular-nums">
                              {avail.toFixed(4)} / {p.bondSol.toFixed(4)} SOL
                            </span>
                          </div>
                          <div className="w-full h-[2px] bg-white/[0.08] overflow-hidden">
                            <div
                              className={`h-full transition-all ${
                                insured ? "bg-white" : "bg-amber-400"
                              }`}
                              style={{ width: `${coverageRatio}%` }}
                            />
                          </div>
                        </div>

                        <HoverExpandDrawer>
                          <div className="pt-3.5 border-t border-white/[0.07] space-y-2.5 font-mono text-[11px]">
                            <div className="grid grid-cols-3 gap-2">
                              <div>
                                <span className="text-zinc-500 block">Locked</span>
                                <span className="text-zinc-200 tabular-nums">
                                  {p.lockedSol.toFixed(4)} SOL ({p.openDisputes})
                                </span>
                              </div>
                              <div>
                                <span className="text-zinc-500 block">Slashed</span>
                                <span className={isSlashed ? "text-rose-400" : "text-zinc-200"}>
                                  {p.disputesBuyerWon} ({p.totalSlashedSol.toFixed(3)} SOL)
                                </span>
                              </div>
                              <div>
                                <span className="text-zinc-500 block">Spec Hash</span>
                                <span className="text-zinc-300">{p.specHashHex.slice(0, 10)}...</span>
                              </div>
                            </div>
                            <div className="flex items-center justify-between gap-2 text-zinc-400">
                              <span className="truncate">Wallet: {p.wallet}</span>
                              <CopyButton value={p.wallet} label="provider wallet" />
                            </div>
                            <div className="flex items-center justify-between gap-2 text-zinc-400">
                              <span className="truncate">PDA: {p.pda}</span>
                              <CopyButton value={p.pda} label="provider PDA" />
                            </div>
                          </div>
                        </HoverExpandDrawer>

                        {isOwner && (
                          <footer className="pt-3.5 border-t border-white/[0.07] flex flex-wrap items-center gap-2">
                            <input
                              id={`topup-${p.wallet}`}
                              type="number"
                              step="0.01"
                              min="0.001"
                              aria-label={`Top up amount for ${meta?.name || p.wallet}`}
                              value={topUpAmounts[p.wallet] ?? "0.05"}
                              onChange={(e) =>
                                setTopUpAmounts((prev) => ({
                                  ...prev,
                                  [p.wallet]: e.target.value,
                                }))
                              }
                              className="w-24 px-2.5 py-1.5 rounded-[4px] bg-black border border-white/15 text-xs font-mono text-white"
                            />
                            <button
                              type="button"
                              onClick={() => handleTopUpBond(p.wallet)}
                              disabled={topUpLoadingWallet === p.wallet}
                              className="px-3 py-1.5 rounded-[4px] bg-white hover:bg-zinc-200 text-black text-xs font-mono font-medium transition-colors disabled:opacity-50"
                            >
                              {topUpLoadingWallet === p.wallet ? "Topping up..." : "+ Top Up SOL"}
                            </button>
                          </footer>
                        )}
                      </article>
                    );
                  })}
                </div>
              ) : (
                <div className="noir-panel rounded-md p-6 text-xs font-mono text-zinc-400">
                  {hasLiveProviders
                    ? `No providers matching "${searchQuery}".`
                    : "Connect to Solana Devnet or click Refresh to inspect live providers."}
                </div>
              )}
            </section>
          )}
        </div>

        {/* TAB 4: DISPUTES */}
        <div role="tabpanel" aria-labelledby="tab-disputes" hidden={activeTab !== "disputes"}>
          {activeTab === "disputes" && (
            <section className="space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-1 border-b border-white/[0.07]">
                <p className="text-[11px] font-mono uppercase tracking-[0.14em] text-zinc-500">
                  Claim History &amp; Community Governance
                </p>
                <span className="text-xs font-mono text-zinc-400">
                  {hasLiveDisputes ? `${filteredDisputes.length} On-Chain` : "Sample"}
                </span>
              </div>

              {hasLiveDisputes ? (
                filteredDisputes.length > 0 ? (
                  <div className="space-y-3">
                    {filteredDisputes.map((d) => {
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
                        <article
                          key={d.pda}
                          tabIndex={0}
                          className="noir-panel rounded-md p-4 sm:p-5 space-y-3.5"
                        >
                          <header className="flex flex-wrap items-center justify-between gap-4">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <span
                                className={`w-2 h-2 rounded-full shrink-0 ${
                                  d.status === "BuyerWins"
                                    ? "bg-emerald-400"
                                    : d.status === "Open"
                                    ? "bg-amber-400"
                                    : "bg-zinc-500"
                                }`}
                                aria-hidden="true"
                              />
                              <span className="font-mono text-sm font-medium text-white">
                                {d.pda.slice(0, 6)}...{d.pda.slice(-5)}
                              </span>
                              <span
                                className={`text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded-[3px] border ${
                                  d.status === "BuyerWins"
                                    ? "text-emerald-300 border-emerald-500/35"
                                    : d.status === "Open"
                                    ? "text-amber-300 border-amber-500/35"
                                    : "text-zinc-400 border-white/15"
                                }`}
                              >
                                {d.status}
                              </span>
                            </div>

                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-5 font-mono text-xs flex-1 max-w-2xl">
                              <div>
                                <span className="text-zinc-500 block text-[10px] uppercase tracking-wider">
                                  Claim
                                </span>
                                <span className="text-white tabular-nums">
                                  {d.claimAmountSol.toFixed(4)} SOL
                                </span>
                              </div>
                              <div>
                                <span className="text-zinc-500 block text-[10px] uppercase tracking-wider">
                                  Votes ({tally.buyerVotes}B / {tally.providerVotes}P)
                                </span>
                                <div className="w-28 h-[2px] mt-2 bg-white/[0.08] overflow-hidden flex">
                                  <div
                                    className="bg-white h-full transition-all"
                                    style={{ width: `${totalVotes === 0 ? 0 : buyerPct}%` }}
                                  />
                                  <div
                                    className="bg-zinc-600 h-full transition-all"
                                    style={{ width: `${totalVotes === 0 ? 0 : 100 - buyerPct}%` }}
                                  />
                                </div>
                              </div>
                              <div className="hidden sm:block text-right">
                                <span className="text-zinc-500 block text-[10px] uppercase tracking-wider">
                                  Settlement
                                </span>
                                <span className="text-zinc-200 tabular-nums">
                                  {d.status === "Open"
                                    ? minWaitMet
                                      ? "1d Wait Met"
                                      : `Locks ${formatCountdown(remainingSec)}`
                                    : d.status === "BuyerWins" || d.status === "TimedOut"
                                    ? `${(d.claimAmountSol + d.depositAmountSol).toFixed(4)} SOL`
                                    : "Deposit Forfeited"}
                                </span>
                              </div>
                            </div>
                          </header>

                          {d.status === "Open" && (
                            <div className="pt-3 border-t border-white/[0.07] flex flex-wrap items-center justify-between gap-2.5">
                              {isApiClusterMismatch ? (
                                <span className="text-[11px] font-mono text-amber-300">
                                  Switch cluster to Devnet to vote or close.
                                </span>
                              ) : !connected ? (
                                <span className="text-[11px] font-mono text-zinc-500">
                                  Connect a neutral wallet to vote Buyer or Provider.
                                </span>
                              ) : isParty ? (
                                <span className="text-[11px] font-mono text-zinc-500">
                                  {isBuyer
                                    ? "Buyer cannot self-vote. Close unlocks after 1 day."
                                    : "Disputed provider cannot self-vote."}
                                </span>
                              ) : (
                                <div className="flex flex-wrap items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => handleCastVote(d.pda, "buyer")}
                                    disabled={votingKey !== null}
                                    className={`px-3 py-1 rounded-[4px] text-xs font-mono transition-colors disabled:opacity-50 ${
                                      tally.viewerVote === "buyer"
                                        ? "bg-white text-black font-medium"
                                        : "border border-white/15 hover:border-white/40 text-zinc-200"
                                    }`}
                                  >
                                    {votingKey === `${d.pda}:buyer` ? "Signing..." : "Vote Buyer"}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => handleCastVote(d.pda, "provider")}
                                    disabled={votingKey !== null}
                                    className={`px-3 py-1 rounded-[4px] text-xs font-mono transition-colors disabled:opacity-50 ${
                                      tally.viewerVote === "provider"
                                        ? "bg-white text-black font-medium"
                                        : "border border-white/15 hover:border-white/40 text-zinc-200"
                                    }`}
                                  >
                                    {votingKey === `${d.pda}:provider`
                                      ? "Signing..."
                                      : "Vote Provider"}
                                  </button>
                                </div>
                              )}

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
                                    className="px-3 py-1 rounded-[4px] bg-white hover:bg-zinc-200 text-black text-xs font-mono font-medium transition-colors disabled:opacity-35"
                                  >
                                    {closingPdas.has(d.pda)
                                      ? "Signing..."
                                      : !minWaitMet
                                      ? `Close in ${formatCountdown(remainingSec)}`
                                      : totalVotes === 0
                                      ? "Needs Votes"
                                      : isTied
                                      ? "Vote Tied"
                                      : `Close (${majorityLabel})`}
                                  </button>
                                  {minWaitMet &&
                                    totalVotes === 0 &&
                                    nowUnix >=
                                      d.openedAt + (onChainConfig?.resolveTimeoutSec || 86400) && (
                                      <button
                                        type="button"
                                        onClick={() => handleClaimTimeout(d)}
                                        disabled={claimingPdas.has(d.pda)}
                                        className="px-3 py-1 rounded-[4px] border border-white/20 hover:border-white/50 text-zinc-200 text-xs font-mono transition-colors disabled:opacity-50"
                                      >
                                        {claimingPdas.has(d.pda)
                                          ? "Claiming..."
                                          : "Timeout Refund"}
                                      </button>
                                    )}
                                </div>
                              )}
                            </div>
                          )}

                          <HoverExpandDrawer>
                            <div className="pt-3 border-t border-white/[0.07] flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono text-zinc-400">
                              <div className="flex flex-wrap items-center gap-4">
                                <span>Buyer: {d.buyer.slice(0, 6)}...{d.buyer.slice(-4)}</span>
                                <span>Provider: {d.provider.slice(0, 6)}...{d.provider.slice(-4)}</span>
                                <span>Deposit: {d.depositAmountSol.toFixed(4)} SOL</span>
                              </div>
                              <div className="flex items-center gap-2.5">
                                <a
                                  href={
                                    isLocalhostRpc
                                      ? `https://explorer.solana.com/address/${d.pda}?cluster=custom&customUrl=${encodeURIComponent("http://127.0.0.1:8899")}`
                                      : `https://explorer.solana.com/address/${d.pda}?cluster=devnet`
                                  }
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-zinc-200 hover:text-white hover:underline"
                                >
                                  Explorer -&gt;
                                </a>
                                <CopyButton value={d.pda} label="dispute PDA" />
                              </div>
                            </div>
                          </HoverExpandDrawer>
                        </article>
                      );
                    })}
                  </div>
                ) : (
                  <div className="noir-panel rounded-md p-6 text-xs font-mono text-zinc-400">
                    No disputes matching &ldquo;{searchQuery}&rdquo;.
                  </div>
                )
              ) : (
                <div className="noir-panel rounded-md p-5 flex items-center justify-between font-mono text-xs text-zinc-300">
                  <span>8vKYbW2Qo...jf98M (Sample)</span>
                  <span className="text-emerald-400">BuyerWins · 0.0200 SOL</span>
                </div>
              )}
            </section>
          )}
        </div>

        {/* TAB 5: ARBITER PORTAL */}
        <div role="tabpanel" aria-labelledby="tab-arbiter" hidden={activeTab !== "arbiter"}>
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
            <section className="space-y-4">
              <div className="noir-panel rounded-md p-6 space-y-2">
                <h2 className="font-display text-lg font-medium text-white tracking-[-0.02em]">
                  Insurance, Not Escrow
                </h2>
                <p className="text-sm text-zinc-400 max-w-2xl">
                  Buyers settle instant x402 payments directly without pre-locking funds. Slashed provider bonds reimburse verifiable violations.
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {[
                  {
                    num: "01",
                    title: "249-Byte Receipts",
                    summary: "Ed25519 binary receipts verified natively.",
                    detail:
                      "Fixed 249-byte little-endian receipts bind request, response, price, spec_hash, and timestamp; open_dispute introspects Solana's Ed25519 precompile with u16::MAX guards.",
                  },
                  {
                    num: "02",
                    title: "Deterministic Audits",
                    summary: "Off-chain JSON verified against on-chain spec_hash.",
                    detail:
                      "JSON Schema (AJV), numerical range bounds, and freshness rules are verified deterministically without needing to store heavy schemas in Solana rent.",
                  },
                  {
                    num: "03",
                    title: "1-Day Community & Arbiter",
                    summary: "Neutral community voting plus Arbiter Portal.",
                    detail:
                      "Authorized Arbiters settle anytime during 24h; otherwise non-party wallets vote Buyer vs Provider and the Buyer settles by majority after 1 day minimum.",
                  },
                ].map((card) => (
                  <article
                    key={card.num}
                    tabIndex={0}
                    className="noir-panel rounded-md p-5 space-y-2.5"
                  >
                    <header className="text-[11px] font-mono text-zinc-500">
                      {card.num}
                    </header>
                    <h3 className="font-display text-base font-medium text-white">
                      {card.title}
                    </h3>
                    <p className="text-xs text-zinc-400">{card.summary}</p>
                    <HoverExpandDrawer>
                      <p className="pt-3 mt-2 border-t border-white/[0.07] text-xs text-zinc-300 leading-relaxed">
                        {card.detail}
                      </p>
                    </HoverExpandDrawer>
                  </article>
                ))}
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
