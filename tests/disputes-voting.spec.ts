import { expect } from "chai";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import { Keypair, PublicKey } from "@solana/web3.js";
import { createProviderApp, signWithKeypair } from "../services/provider-api/src/server";
import { SPEC_HASH } from "../services/provider-api/src/spec";
import {
  createDisputesRouter,
  DisputeVoteRecord,
  getEffectiveMinWaitSec,
  ONE_DAY_SEC,
  summarizeVotesForDispute,
} from "../services/provider-api/src/disputes-router";
import express from "express";

function startApp(app: express.Application): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("community voting & gated arbiter resolution API", () => {
  const providerKp = Keypair.generate();
  const arbiterKp = Keypair.generate();
  const voterA = Keypair.generate();
  const voterB = Keypair.generate();
  const disputePda = Keypair.generate().publicKey.toBase58();

  let prevPortalWallet: string | undefined;
  let prevPortalPassword: string | undefined;
  let prevMinWait: string | undefined;

  beforeEach(() => {
    prevPortalWallet = process.env.ARBITER_PORTAL_WALLET;
    prevPortalPassword = process.env.ARBITER_PORTAL_PASSWORD;
    prevMinWait = process.env.BUYER_CLOSE_MIN_WAIT_SEC;
    process.env.ARBITER_PORTAL_WALLET = Keypair.generate().publicKey.toBase58();
    process.env.ARBITER_PORTAL_PASSWORD = "test-only-ephemeral-secret";
    delete process.env.BUYER_CLOSE_MIN_WAIT_SEC;
  });

  afterEach(() => {
    if (prevPortalWallet === undefined) delete process.env.ARBITER_PORTAL_WALLET;
    else process.env.ARBITER_PORTAL_WALLET = prevPortalWallet;
    if (prevPortalPassword === undefined) delete process.env.ARBITER_PORTAL_PASSWORD;
    else process.env.ARBITER_PORTAL_PASSWORD = prevPortalPassword;
    if (prevMinWait === undefined) delete process.env.BUYER_CLOSE_MIN_WAIT_SEC;
    else process.env.BUYER_CLOSE_MIN_WAIT_SEC = prevMinWait;
  });

  it("blocks unauthenticated /arbiter/resolve calls (no auto-resolve from Playground/Disputes)", async () => {
    const app = createProviderApp({
      providerKeypair: providerKp,
      arbiterKeypair: arbiterKp,
      specHash: SPEC_HASH,
      priceLamports: 10_000_000,
      requirePayment: false,
      rpcUrl: "http://127.0.0.1:8899",
    });
    const { server, baseUrl } = await startApp(app);
    try {
      const res = await fetch(`${baseUrl}/arbiter/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          responsePayload: { temperature: 9999 },
        }),
      });
      expect(res.status).to.equal(401);
      const body: any = await res.json();
      expect(body.error).to.include("Unauthorized arbiter settlement");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("enforces signature, wrong-signer, wrong-message, and single-use challenge rejections", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "justice402-votes-"));
    const store = new Map<string, Map<string, DisputeVoteRecord>>();
    const app = express();
    app.use(express.json());
    app.use(
      "/disputes",
      createDisputesRouter({
        rpcUrl: "http://127.0.0.1:8899",
        arbiterKeypair: arbiterKp,
        votesStore: store,
        votesDirPath: tmpDir,
      })
    );

    const { server, baseUrl } = await startApp(app);
    try {
      // 1. Fresh challenge: wrong signature bytes -> specific signature rejection
      const chRes1 = await fetch(
        `${baseUrl}/disputes/challenge?disputePda=${disputePda}&wallet=${voterA.publicKey.toBase58()}&choice=buyer`
      );
      expect(chRes1.status).to.equal(200);
      const ch1: any = await chRes1.json();
      expect(ch1.message).to.include("Justice402 Community Vote");

      const badBytesRes = await fetch(`${baseUrl}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet: voterA.publicKey.toBase58(),
          choice: "buyer",
          nonce: ch1.nonce,
          signatureBase64: Buffer.alloc(64, 1).toString("base64"),
        }),
      });
      expect(badBytesRes.status).to.equal(401);
      const badBytesBody: any = await badBytesRes.json();
      expect(badBytesBody.error).to.include("Invalid Ed25519 wallet signature");

      // 2. Replaying the consumed challenge nonce -> specific challenge rejection
      const validSig1 = signWithKeypair(Buffer.from(ch1.message), voterA);
      const replayRes = await fetch(`${baseUrl}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet: voterA.publicKey.toBase58(),
          choice: "buyer",
          nonce: ch1.nonce,
          signatureBase64: validSig1.toString("base64"),
        }),
      });
      expect(replayRes.status).to.equal(401);
      const replayBody: any = await replayRes.json();
      expect(replayBody.error).to.include("Invalid or expired vote challenge");

      // 3. Fresh challenge signed by wrong wallet -> signature rejection
      const chRes2 = await fetch(
        `${baseUrl}/disputes/challenge?disputePda=${disputePda}&wallet=${voterA.publicKey.toBase58()}&choice=buyer`
      );
      const ch2: any = await chRes2.json();
      const wrongSignerSig = signWithKeypair(Buffer.from(ch2.message), voterB);
      const wrongSignerRes = await fetch(`${baseUrl}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet: voterA.publicKey.toBase58(),
          choice: "buyer",
          nonce: ch2.nonce,
          signatureBase64: wrongSignerSig.toString("base64"),
        }),
      });
      expect(wrongSignerRes.status).to.equal(401);
      const wrongSignerBody: any = await wrongSignerRes.json();
      expect(wrongSignerBody.error).to.include("Invalid Ed25519 wallet signature");

      // 4. Fresh challenge signed over tampered message -> signature rejection
      const chRes3 = await fetch(
        `${baseUrl}/disputes/challenge?disputePda=${disputePda}&wallet=${voterA.publicKey.toBase58()}&choice=buyer`
      );
      const ch3: any = await chRes3.json();
      const wrongMsgSig = signWithKeypair(Buffer.from(`${ch3.message}\ntampered`), voterA);
      const wrongMsgRes = await fetch(`${baseUrl}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet: voterA.publicKey.toBase58(),
          choice: "buyer",
          nonce: ch3.nonce,
          signatureBase64: wrongMsgSig.toString("base64"),
        }),
      });
      expect(wrongMsgRes.status).to.equal(401);
      const wrongMsgBody: any = await wrongMsgRes.json();
      expect(wrongMsgBody.error).to.include("Invalid Ed25519 wallet signature");

      // 5. Default wait isolation and extension-only overrides
      expect(getEffectiveMinWaitSec()).to.equal(ONE_DAY_SEC);
      process.env.BUYER_CLOSE_MIN_WAIT_SEC = "60";
      expect(getEffectiveMinWaitSec()).to.equal(ONE_DAY_SEC);
      process.env.BUYER_CLOSE_MIN_WAIT_SEC = "172800";
      expect(getEffectiveMinWaitSec()).to.equal(172800);
      delete process.env.BUYER_CLOSE_MIN_WAIT_SEC;

      // Summarize tallies accurately across voters
      const voters = new Map<string, DisputeVoteRecord>();
      voters.set(voterA.publicKey.toBase58(), {
        wallet: voterA.publicKey.toBase58(),
        choice: "buyer",
        votedAt: 1000,
      });
      voters.set(voterB.publicKey.toBase58(), {
        wallet: voterB.publicKey.toBase58(),
        choice: "provider",
        votedAt: 1001,
      });
      voters.set(new PublicKey(crypto.randomBytes(32)).toBase58(), {
        wallet: new PublicKey(crypto.randomBytes(32)).toBase58(),
        choice: "provider",
        votedAt: 1002,
      });
      store.set(disputePda, voters);

      const votesRes = await fetch(
        `${baseUrl}/disputes/votes?viewer=${voterA.publicKey.toBase58()}`
      );
      expect(votesRes.status).to.equal(200);
      const votesBody: any = await votesRes.json();
      expect(votesBody.minBuyerCloseWaitSec).to.equal(ONE_DAY_SEC);
      expect(votesBody.tallies[disputePda].buyerVotes).to.equal(1);
      expect(votesBody.tallies[disputePda].providerVotes).to.equal(2);
      expect(votesBody.tallies[disputePda].viewerVote).to.equal("buyer");

      const directTally = summarizeVotesForDispute(voters, voterB.publicKey.toBase58());
      expect(directTally.totalVotes).to.equal(3);
      expect(directTally.viewerVote).to.equal("provider");
    } finally {
      await new Promise((r) => server.close(r));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
