/**
 * Updates Justice402 Global Config on Devnet (HNzoeY5QFZSFhdB1eZ3PLFHRqfxgNxEFmc56CWN3WEG)
 * to set resolve_timeout = 86400s (1 day) using the upgrade-deployed update_config instruction.
 *
 * Usage:
 *   npx ts-node scripts/update-devnet-config.ts
 */
import * as anchor from "@anchor-lang/core";
import { BN } from "@anchor-lang/core";
import { Connection, Keypair } from "@solana/web3.js";
import fs from "fs";
import path from "path";
import idl from "../target/idl/justice402.json";

const ONE_DAY_SEC = 86_400;

async function main() {
  const rpcUrl = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
  if (rpcUrl.includes("mainnet")) {
    throw new Error("Refusing to run on mainnet");
  }

  const arbiterPath = path.resolve(
    process.cwd(),
    process.env.ARBITER_KEYPAIR_PATH || "./arbiter.json"
  );
  if (!fs.existsSync(arbiterPath)) {
    throw new Error(`Arbiter keypair not found at ${arbiterPath}`);
  }
  const arbiter = Keypair.fromSecretKey(
    Uint8Array.from(JSON.parse(fs.readFileSync(arbiterPath, "utf8")))
  );

  const connection = new Connection(rpcUrl, "confirmed");
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(arbiter), {
    commitment: "confirmed",
  });
  const program: any = new anchor.Program(idl as any, provider);

  const cfgs: any[] = await program.account.config.all();
  if (cfgs.length === 0) {
    throw new Error("Config PDA not found on cluster");
  }
  const configPda = cfgs[0].publicKey;
  const before = cfgs[0].account;
  console.log("Config PDA:", configPda.toBase58());
  console.log("Before resolveTimeout (s):", before.resolveTimeout.toString());

  const sig = await program.methods
    .updateConfig(null, new BN(ONE_DAY_SEC), null)
    .accounts({
      arbiter: arbiter.publicKey,
      config: configPda,
    })
    .signers([arbiter])
    .rpc();

  const after: any = await program.account.config.fetch(configPda);
  console.log("Updated tx:", sig);
  console.log("After resolveTimeout (s):", after.resolveTimeout.toString());
}

main().catch((err) => {
  console.error("Failed to update Config:", err);
  process.exit(1);
});

