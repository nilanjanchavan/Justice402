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

  beforeEach(() => {
    prevPortalWallet = process.env.ARBITER_PORTAL_WALLET;
    prevPortalPassword = process.env.ARBITER_PORTAL_PASSWORD;
    process.env.ARBITER_PORTAL_WALLET = Keypair.generate().publicKey.toBase58();
    process.env.ARBITER_PORTAL_PASSWORD = "test-only-ephemeral-secret";
  });

  afterEach(() => {
    if (prevPortalWallet === undefined) delete process.env.ARBITER_PORTAL_WALLET;
    else process.env.ARBITER_PORTAL_WALLET = prevPortalWallet;
    if (prevPortalPassword === undefined) delete process.env.ARBITER_PORTAL_PASSWORD;
    else process.env.ARBITER_PORTAL_PASSWORD = prevPortalPassword;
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

  it("issues single-use vote challenges and verifies tally summarization rules", async () => {
    const tmpFile = path.join(os.tmpdir(), `justice402-votes-${Date.now()}.json`);
    const store = new Map<string, Map<string, DisputeVoteRecord>>();
    const app = express();
    app.use(express.json());
    app.use(
      "/disputes",
      createDisputesRouter({
        rpcUrl: "http://127.0.0.1:8899",
        arbiterKeypair: arbiterKp,
        votesStore: store,
        persistFilePath: tmpFile,
      })
    );

    const { server, baseUrl } = await startApp(app);
    try {
      const chRes = await fetch(
        `${baseUrl}/disputes/challenge?disputePda=${disputePda}&wallet=${voterA.publicKey.toBase58()}&choice=buyer`
      );
      expect(chRes.status).to.equal(200);
      const ch: any = await chRes.json();
      expect(ch.message).to.include("Justice402 Community Vote");
      expect(ch.nonce).to.be.a("string");

      // Invalid signature must fail with 401
      const badSigRes = await fetch(`${baseUrl}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet: voterA.publicKey.toBase58(),
          choice: "buyer",
          nonce: ch.nonce,
          signatureBase64: Buffer.alloc(64, 1).toString("base64"),
        }),
      });
      expect(badSigRes.status).to.equal(401);

      // Same nonce cannot be replayed after first consumption
      const validSig = signWithKeypair(Buffer.from(ch.message), voterA);
      const replayRes = await fetch(`${baseUrl}/disputes/vote`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          disputePda,
          wallet: voterA.publicKey.toBase58(),
          choice: "buyer",
          nonce: ch.nonce,
          signatureBase64: validSig.toString("base64"),
        }),
      });
      expect(replayRes.status).to.equal(401);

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
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    }
  });
});
