import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import * as anchor from "@anchor-lang/core";
import bs58 from "bs58";
import crypto from "crypto";
import fs from "fs";
import path from "path";

export function parseKeypairEnv(raw: string): Keypair {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(trimmed)));
  }
  return Keypair.fromSecretKey(bs58.decode(trimmed));
}

export function resolveIdlPath(): string {
  const candidates = [
    path.resolve(process.cwd(), "target/idl/justice402.json"),
    path.resolve(__dirname, "../../../target/idl/justice402.json"),
    path.resolve(__dirname, "../../../../target/idl/justice402.json"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("IDL target/idl/justice402.json not found on server");
}

export function verifyEd25519Signature(
  message: Buffer,
  signature: Buffer,
  pubkey: PublicKey
): boolean {
  try {
    const key = crypto.createPublicKey({
      key: Buffer.concat([
        Buffer.from("302a300506032b6570032100", "hex"),
        pubkey.toBuffer(),
      ]),
      format: "der",
      type: "spki",
    });
    return crypto.verify(null, message, key, signature);
  } catch {
    return false;
  }
}

export function createArbiterKeypairLoader(initial?: Keypair): () => Keypair {
  let cached: Keypair | null = initial || null;
  return () => {
    if (cached) return cached;

    const inlineSecret =
      process.env.ARBITER_SECRET_KEY || process.env.ADMIN_SECRET_KEY;
    if (inlineSecret) {
      cached = parseKeypairEnv(inlineSecret);
      return cached;
    }

    const kpPath =
      process.env.ARBITER_KEYPAIR_PATH ||
      process.env.ADMIN_KEYPAIR_PATH ||
      "./arbiter.json";
    if (fs.existsSync(kpPath)) {
      const secret = JSON.parse(fs.readFileSync(kpPath, "utf8"));
      cached = Keypair.fromSecretKey(Uint8Array.from(secret));
      return cached;
    }

    throw new Error(
      "Arbiter keypair not found. Set ARBITER_SECRET_KEY (or ARBITER_KEYPAIR_PATH) on Render."
    );
  };
}

export function createReadonlyProgram(rpcUrl: string): {
  connection: Connection;
  program: anchor.Program<any>;
} {
  if (rpcUrl.includes("mainnet")) {
    throw new Error("Refusing to connect to mainnet");
  }
  const connection = new Connection(rpcUrl, "confirmed");
  const idl = JSON.parse(fs.readFileSync(resolveIdlPath(), "utf8"));
  const program = new anchor.Program(idl as any, { connection } as any);
  return { connection, program };
}

export async function fetchClusterUnixTime(
  connection: Connection,
  strict = false
): Promise<number> {
  try {
    const slot = await connection.getSlot("confirmed");
    const bt = await connection.getBlockTime(slot);
    if (typeof bt === "number" && bt > 0) return bt;
  } catch {
    if (strict) {
      throw new Error("Cluster block time unavailable from Solana RPC; retry shortly.");
    }
  }
  if (strict) {
    throw new Error("Cluster block time unavailable from Solana RPC; retry shortly.");
  }
  return Math.floor(Date.now() / 1000);
}

