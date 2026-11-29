/**
 * Community voting & Buyer 1-day majority-vote dispute close router.
 * Zero secrets stored in code; voter wallets authenticate with Ed25519 signMessage,
 * and buyer vote-close returns a partial-signed buyer_close_dispute transaction
 * that must be signed on-chain by both the buyer and the configured arbiter.
 */
import { Router, Request, Response } from "express";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import * as anchor from "@anchor-lang/core";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "@solana/spl-token";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import {
  getBuyerRecordPda,
  getConfigPda,
  getProviderPda,
  getVaultPda,
} from "@justice402/anchor-client";
import {
  createArbiterKeypairLoader,
  createReadonlyProgram,
  fetchClusterUnixTime,
  resolveIdlPath,
  verifyEd25519Signature,
} from "./solana-helpers";

export const ONE_DAY_SEC = 86_400;
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MAX_CHALLENGES = 1000;
const MAX_DISPUTES_TRACKED = 500;
const MAX_VOTERS_PER_DISPUTE = 2000;

export type VoteChoice = "buyer" | "provider";

export interface DisputeVoteRecord {
  wallet: string;
  choice: VoteChoice;
  votedAt: number;
}

export interface DisputeVoteTally {
  buyerVotes: number;
  providerVotes: number;
  totalVotes: number;
  viewerVote?: VoteChoice;
  voters: DisputeVoteRecord[];
}

export interface DisputesRouterOptions {
  rpcUrl?: string;
  arbiterKeypair?: Keypair;
  votesStore?: Map<string, Map<string, DisputeVoteRecord>>;
  votesDirPath?: string;
  persistDisputeVotes?: (
    disputePda: string,
    records: DisputeVoteRecord[]
  ) => Promise<void>;
}

function buildVoteChallengeMessage(params: {
  disputePda: string;
  wallet: string;
  choice: VoteChoice;
  nonce: string;
}): string {
  return [
    "Justice402 Community Vote",
    `Dispute: ${params.disputePda}`,
    `Wallet: ${params.wallet}`,
    `Vote: ${params.choice}`,
    `Nonce: ${params.nonce}`,
  ].join("\n");
}

function formatDurationShort(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function parseVoteRecords(raw: unknown): Map<string, DisputeVoteRecord> {
  const map = new Map<string, DisputeVoteRecord>();
  if (!Array.isArray(raw)) return map;
  for (const rec of raw) {
    if (
      rec &&
      typeof rec.wallet === "string" &&
      (rec.choice === "buyer" || rec.choice === "provider") &&
      typeof rec.votedAt === "number"
    ) {
      map.set(rec.wallet, {
        wallet: rec.wallet,
        choice: rec.choice,
        votedAt: rec.votedAt,
      });
    }
  }
  return map;
}

function loadVotesFromDir(dirPath: string): Map<string, Map<string, DisputeVoteRecord>> {
  const result = new Map<string, Map<string, DisputeVoteRecord>>();
  try {
    if (!fs.existsSync(dirPath)) return result;
    for (const file of fs.readdirSync(dirPath)) {
      if (!file.endsWith(".json") || file.endsWith(".tmp.json")) continue;
      const disputePda = file.slice(0, -".json".length);
      try {
        new PublicKey(disputePda);
      } catch {
        continue;
      }
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dirPath, file), "utf8"));
        const map = parseVoteRecords(raw);
        if (map.size > 0) result.set(disputePda, map);
      } catch {
        // Ignore single corrupt dispute vote file
      }
    }
  } catch {
    // Ignore unreadable cache directory
  }
  return result;
}

async function persistDisputeFileAtomically(
  dirPath: string,
  disputePda: string,
  records: DisputeVoteRecord[]
): Promise<void> {
  await fs.promises.mkdir(dirPath, { recursive: true });
  const target = path.join(dirPath, `${disputePda}.json`);
  const tmp = path.join(
    dirPath,
    `${disputePda}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp.json`
  );
  await fs.promises.writeFile(tmp, JSON.stringify(records, null, 2), "utf8");
  await fs.promises.rename(tmp, target);
}

export function getEffectiveMinWaitSec(onChainResolveTimeout?: number): number {
  let overrideVal = 0;
  const envVal = process.env.BUYER_CLOSE_MIN_WAIT_SEC;
  if (envVal !== undefined && envVal.trim() !== "") {
    if (!/^\d+$/.test(envVal.trim())) {
      throw new Error("BUYER_CLOSE_MIN_WAIT_SEC must be a positive safe integer");
    }
    const parsed = Number(envVal.trim());
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
      throw new Error("BUYER_CLOSE_MIN_WAIT_SEC must be a positive safe integer");
    }
    overrideVal = parsed;
  }
  return Math.max(ONE_DAY_SEC, overrideVal, onChainResolveTimeout || 0);
}

export function summarizeVotesForDispute(
  voterMap: Map<string, DisputeVoteRecord> | undefined,
  viewerWallet?: string
): DisputeVoteTally {
  const voters = voterMap ? Array.from(voterMap.values()) : [];
  let buyerVotes = 0;
  let providerVotes = 0;
  let viewerVote: VoteChoice | undefined;
  for (const v of voters) {
    if (v.choice === "buyer") buyerVotes += 1;
    else providerVotes += 1;
    if (viewerWallet && v.wallet === viewerWallet) {
      viewerVote = v.choice;
    }
  }
  return {
    buyerVotes,
    providerVotes,
    totalVotes: voters.length,
    viewerVote,
    voters: voters.slice(-25),
  };
}

export function createDisputesRouter(options: DisputesRouterOptions = {}): Router {
  const router = Router();
  const votesDir =
    options.votesDirPath ||
    path.resolve(process.cwd(), "services/provider-api/.dispute-votes");

  const votesStore: Map<string, Map<string, DisputeVoteRecord>> =
    options.votesStore || loadVotesFromDir(votesDir);
  const settledDisputes = new Set<string>();
  const persistDispute =
    options.persistDisputeVotes ||
    ((disputePda: string, records: DisputeVoteRecord[]) =>
      persistDisputeFileAtomically(votesDir, disputePda, records));

  const loadArbiterKeypair = createArbiterKeypairLoader(options.arbiterKeypair);
  const voteChallenges = new Map<
    string,
    { disputePda: string; wallet: string; choice: VoteChoice; expiresAt: number }
  >();

  function pruneChallenges() {
    const now = Date.now();
    for (const [k, v] of voteChallenges.entries()) {
      if (v.expiresAt < now) voteChallenges.delete(k);
    }
    while (voteChallenges.size >= MAX_CHALLENGES) {
      const oldest = voteChallenges.keys().next().value;
      if (!oldest) break;
      voteChallenges.delete(oldest);
    }
  }

  function evictSettledIfAtCapacity(): boolean {
    if (votesStore.size < MAX_DISPUTES_TRACKED) return true;
    for (const key of votesStore.keys()) {
      if (settledDisputes.has(key)) {
        votesStore.delete(key);
        settledDisputes.delete(key);
        return true;
      }
    }
    return false;
  }

  // GET /disputes/votes — public tallies for all tracked disputes
  router.get("/votes", (req: Request, res: Response) => {
    const viewerRaw = req.query.viewer;
    let viewerWallet: string | undefined;
    if (typeof viewerRaw === "string" && viewerRaw.trim()) {
      try {
        viewerWallet = new PublicKey(viewerRaw.trim()).toBase58();
      } catch {
        viewerWallet = undefined;
      }
    }

    let minBuyerCloseWaitSec: number;
    try {
      minBuyerCloseWaitSec = getEffectiveMinWaitSec();
    } catch (err: any) {
      res.status(500).json({ error: err?.message || "Invalid BUYER_CLOSE_MIN_WAIT_SEC" });
      return;
    }

    const tallies: Record<string, DisputeVoteTally> = {};
    for (const [disputePda, voterMap] of votesStore.entries()) {
      tallies[disputePda] = summarizeVotesForDispute(voterMap, viewerWallet);
    }

    res.json({
      minBuyerCloseWaitSec,
      tallies,
    });
  });

  // GET /disputes/challenge — issue single-use vote signature challenge
  router.get("/challenge", (req: Request, res: Response) => {
    const disputeRaw = String(req.query.disputePda || "").trim();
    const walletRaw = String(req.query.wallet || "").trim();
    const choiceRaw = String(req.query.choice || "").trim();

    if (choiceRaw !== "buyer" && choiceRaw !== "provider") {
      res.status(400).json({ error: "choice must be 'buyer' or 'provider'" });
      return;
    }

    let disputePda: string;
    let wallet: string;
    try {
      disputePda = new PublicKey(disputeRaw).toBase58();
      wallet = new PublicKey(walletRaw).toBase58();
    } catch {
      res.status(400).json({ error: "Valid disputePda and wallet are required" });
      return;
    }

    pruneChallenges();
    const nonce = crypto.randomBytes(16).toString("hex");
    voteChallenges.set(nonce, {
      disputePda,
      wallet,
      choice: choiceRaw,
      expiresAt: Date.now() + CHALLENGE_TTL_MS,
    });

    res.json({
      nonce,
      message: buildVoteChallengeMessage({
        disputePda,
        wallet,
        choice: choiceRaw,
        nonce,
      }),
    });
  });

  // POST /disputes/vote — verify voter wallet signature and atomically record community vote
  router.post("/vote", async (req: Request, res: Response) => {
    try {
      const { disputePda: disputeRaw, wallet: walletRaw, choice, nonce, signatureBase64 } =
        req.body || {};

      if (choice !== "buyer" && choice !== "provider") {
        res.status(400).json({ error: "choice must be 'buyer' or 'provider'" });
        return;
      }

      if (!nonce || !signatureBase64) {
        res.status(400).json({ error: "nonce and signatureBase64 are required" });
        return;
      }

      let disputePk: PublicKey;
      let walletPk: PublicKey;
      try {
        disputePk = new PublicKey(String(disputeRaw || "").trim());
        walletPk = new PublicKey(String(walletRaw || "").trim());
      } catch {
        res.status(400).json({ error: "Valid disputePda and wallet public keys are required" });
        return;
      }

      const disputePda = disputePk.toBase58();
      const wallet = walletPk.toBase58();

      const challenge = voteChallenges.get(String(nonce));
      if (
        !challenge ||
        challenge.expiresAt < Date.now() ||
        challenge.disputePda !== disputePda ||
        challenge.wallet !== wallet ||
        challenge.choice !== choice
      ) {
        res.status(401).json({ error: "Invalid or expired vote challenge" });
        return;
      }
      voteChallenges.delete(String(nonce));

      const expectedMsg = Buffer.from(
        buildVoteChallengeMessage({
          disputePda,
          wallet,
          choice,
          nonce: String(nonce),
        })
      );
      const sigBuf = Buffer.from(String(signatureBase64), "base64");
      if (!verifyEd25519Signature(expectedMsg, sigBuf, walletPk)) {
        res.status(401).json({ error: "Invalid Ed25519 wallet signature for vote" });
        return;
      }

      const rpcUrl = options.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
      const { program } = createReadonlyProgram(rpcUrl);
      const disputeAccount: any = await (program.account as any).dispute.fetch(disputePk);

      if (!disputeAccount?.status?.open) {
        settledDisputes.add(disputePda);
        res.status(400).json({ error: "Cannot vote on a dispute that is already closed." });
        return;
      }

      const buyerStr = disputeAccount.buyer.toBase58();
      const providerStr = disputeAccount.provider.toBase58();
      if (wallet === buyerStr || wallet === providerStr) {
        res.status(403).json({
          error:
            "Dispute buyer and provider cannot vote on their own dispute. Connect another wallet to vote.",
        });
        return;
      }

      const existingMap = votesStore.get(disputePda);
      if (!existingMap && !evictSettledIfAtCapacity()) {
        res.status(503).json({
          error: "Open dispute voting capacity reached; settle older disputes before adding new ones.",
        });
        return;
      }

      if (existingMap && !existingMap.has(wallet) && existingMap.size >= MAX_VOTERS_PER_DISPUTE) {
        res.status(429).json({ error: "Maximum voters reached for this dispute" });
        return;
      }

      // Build candidate map and persist atomically before mutating live state
      const candidateMap = new Map<string, DisputeVoteRecord>(existingMap || []);
      candidateMap.set(wallet, {
        wallet,
        choice,
        votedAt: Math.floor(Date.now() / 1000),
      });

      try {
        await persistDispute(disputePda, Array.from(candidateMap.values()));
      } catch (persistErr: any) {
        res.status(503).json({
          error: `Vote persistence failed; previous tally preserved. Retry shortly (${persistErr?.message || persistErr})`,
        });
        return;
      }

      votesStore.set(disputePda, candidateMap);

      res.json({
        disputePda,
        tally: summarizeVotesForDispute(candidateMap, wallet),
      });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || "Failed to record community vote" });
    }
  });

  // POST /disputes/buyer-close — build partial-signed buyer_close_dispute tx after >= 1 day by majority vote
  router.post("/buyer-close", async (req: Request, res: Response) => {
    try {
      const { disputePda: disputeRaw, wallet: walletRaw } = req.body || {};

      let disputePk: PublicKey;
      let buyerPk: PublicKey;
      try {
        disputePk = new PublicKey(String(disputeRaw || "").trim());
        buyerPk = new PublicKey(String(walletRaw || "").trim());
      } catch {
        res.status(400).json({ error: "Valid disputePda and wallet are required" });
        return;
      }

      const disputePda = disputePk.toBase58();
      const rpcUrl = options.rpcUrl || process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
      const { connection } = createReadonlyProgram(rpcUrl);

      const arbiterKp = loadArbiterKeypair();
      const wallet = new anchor.Wallet(arbiterKp);
      const anchorProvider = new anchor.AnchorProvider(connection, wallet, {
        commitment: "confirmed",
      });
      const idl = JSON.parse(fs.readFileSync(resolveIdlPath(), "utf8"));
      const program = new anchor.Program(idl as any, anchorProvider);

      const disputeAccount: any = await (program.account as any).dispute.fetch(disputePk);
      if (!disputeAccount?.status?.open) {
        settledDisputes.add(disputePda);
        res.status(400).json({ error: "Dispute is already closed on-chain." });
        return;
      }

      const onChainBuyer = disputeAccount.buyer as PublicKey;
      if (!onChainBuyer.equals(buyerPk)) {
        res.status(403).json({
          error:
            "Only the dispute buyer (after 1 day minimum) or the Arbiter can close this dispute.",
        });
        return;
      }

      const configAccounts: any[] = await (program.account as any).config.all();
      if (configAccounts.length === 0) {
        res.status(500).json({ error: "On-chain Config account not found" });
        return;
      }
      const configAccount = configAccounts[0].account;

      if (!arbiterKp.publicKey.equals(configAccount.arbiter)) {
        res.status(403).json({
          error: `Backend signer (${arbiterKp.publicKey.toBase58()}) does not match on-chain Config arbiter.`,
        });
        return;
      }

      const onChainResolveTimeout = Number(configAccount.resolveTimeout.toString());
      const minWaitSec = getEffectiveMinWaitSec(onChainResolveTimeout);
      let chainNow: number;
      try {
        chainNow = await fetchClusterUnixTime(connection, true);
      } catch (clockErr: any) {
        res.status(503).json({ error: clockErr?.message || "Cluster time unavailable" });
        return;
      }

      const openedAt = Number(disputeAccount.openedAt.toString());
      const elapsed = chainNow - openedAt;

      if (elapsed < minWaitSec) {
        const remainingSec = minWaitSec - elapsed;
        res.status(400).json({
          error: `Buyer close requires at least ${formatDurationShort(minWaitSec)} from dispute creation. ${formatDurationShort(remainingSec)} remaining.`,
          remainingSec,
          minWaitSec,
        });
        return;
      }

      const tally = summarizeVotesForDispute(votesStore.get(disputePda));
      if (tally.totalVotes === 0) {
        res.status(400).json({
          error:
            "No community votes cast yet. Dispute remains open for community voting or Arbiter review.",
        });
        return;
      }

      if (tally.buyerVotes === tally.providerVotes) {
        res.status(400).json({
          error: `Community vote is currently tied (${tally.buyerVotes} vs ${tally.providerVotes}). Wait for another vote or Arbiter review.`,
        });
        return;
      }

      const ruling: "BuyerWins" | "ProviderWins" =
        tally.buyerVotes > tally.providerVotes ? "BuyerWins" : "ProviderWins";

      const reportText = [
        `DisputePDA: ${disputePda}`,
        `SettlementMode: CommunityVoteBuyerClose`,
        `BuyerVotes: ${tally.buyerVotes}`,
        `ProviderVotes: ${tally.providerVotes}`,
        `SelectedRuling: ${ruling}`,
      ].join("\n");
      const rulingHash = crypto.createHash("sha256").update(reportText).digest();

      const providerWallet = disputeAccount.provider as PublicKey;
      const [configPda] = getConfigPda(program.programId);
      const [vaultPda] = getVaultPda(program.programId, configPda);
      const [providerPda] = getProviderPda(program.programId, providerWallet);
      const [buyerRecordPda] = getBuyerRecordPda(
        program.programId,
        providerWallet,
        onChainBuyer
      );

      const buyerTokenAccount = getAssociatedTokenAddressSync(
        configAccount.usdcMint,
        onChainBuyer
      );

      const tx = new Transaction();
      const ataInfo = await connection.getAccountInfo(buyerTokenAccount);
      if (!ataInfo) {
        tx.add(
          createAssociatedTokenAccountIdempotentInstruction(
            buyerPk,
            buyerTokenAccount,
            onChainBuyer,
            configAccount.usdcMint
          )
        );
      }

      const anchorRuling = ruling === "BuyerWins" ? { buyerWins: {} } : { providerWins: {} };
      const ix = await (program.methods as any)
        .buyerCloseDispute(anchorRuling, Array.from(rulingHash))
        .accounts({
          buyer: onChainBuyer,
          arbiter: arbiterKp.publicKey,
          config: configPda,
          dispute: disputePk,
          provider: providerPda,
          buyerRecord: buyerRecordPda,
          vault: vaultPda,
          buyerTokenAccount,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .instruction();
      tx.add(ix);

      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");

      // Re-check tally synchronously after all awaits before signing
      const latestTally = summarizeVotesForDispute(votesStore.get(disputePda));
      if (
        latestTally.buyerVotes !== tally.buyerVotes ||
        latestTally.providerVotes !== tally.providerVotes
      ) {
        res.status(409).json({
          error: "Community votes changed while building close transaction. Retry the request.",
        });
        return;
      }

      tx.feePayer = buyerPk;
      tx.recentBlockhash = blockhash;
      tx.partialSign(arbiterKp);

      const serialized = tx.serialize({ requireAllSignatures: false });
      res.json({
        transactionBase64: serialized.toString("base64"),
        blockhash,
        lastValidBlockHeight,
        ruling,
        buyerVotes: latestTally.buyerVotes,
        providerVotes: latestTally.providerVotes,
        rulingHashHex: rulingHash.toString("hex"),
        reportText,
      });
    } catch (err: any) {
      const msg = err?.message || "Failed to build buyer vote-close transaction";
      res.status(500).json({ error: msg });
    }
  });

  return router;
}
