# Justice402

**Post-Payment SLA Insurance for HTTP [x402](https://x402.org) APIs on Solana.**

HTTP x402 settles micro-payments in a single round trip, but once a payment confirms on-chain, buyers have no native recourse if an API returns malformed payloads, out-of-range numbers, stale timestamps, or fabricated data. **Justice402 secures x402 without pre-payment escrow**: providers stake collateral in a Solana SPL Vault PDA against an immutable `spec_hash` and attach a 249-byte Ed25519 receipt to every paid response. Honest requests clear with zero dispute overhead; verifiable spec violations unlock on-chain slashing and refunds via a **Password-Gated Arbiter Portal**, **Community Majority Voting (after 24h)**, or a **Permissionless Timeout Refund**.

---

## Why Justice402 vs. Escrow?

| Property | Traditional Pre-Payment Escrow | Justice402 (Post-Payment Bond Insurance) |
| :--- | :--- | :--- |
| **Honest Request Latency** | Extra tx to fund escrow + extra tx to release | Zero extra on-chain txs (`< 1s` x402 flow) |
| **Buyer Capital Efficiency** | Funds locked upfront per API call | Funds move only at purchase; provider bond covers risk |
| **Enforcement Mechanism** | Manual release / custodial lock | Cryptographic 249-byte receipt + deterministic spec audit |
| **Liveness Failure Mode** | Funds trapped until arbiter signs | Permissionless `claim_timeout` refund after `resolve_timeout` |

---

## Live Deployments & Verified Devnet Proof

- **Solana Devnet Program**: [`D8uK7oT6f1pcZzK2Dq1NhL7wdNp51sS5ZhuNy4wf8WYD`](https://explorer.solana.com/address/D8uK7oT6f1pcZzK2Dq1NhL7wdNp51sS5ZhuNy4wf8WYD?cluster=devnet) *(Settled via SPL Vault in Wrapped SOL)*
- **Verified Demo Execution Log**: [`docs/DEMO_RUN.md`](docs/DEMO_RUN.md) & [`docs/demo-run.json`](docs/demo-run.json)
- **Web Dashboard & Backend API**: Next.js 14 dashboard (`dashboard/`, deployable on Vercel via `NEXT_PUBLIC_PROVIDER_API_URL`) connected to the Express Provider, Community Voting & Arbiter API (`services/provider-api/`, deployable on Render)

---

## Tech Stack

| Layer | Technologies & Libraries | Role in Justice402 |
| :--- | :--- | :--- |
| **On-Chain Program** | Rust (2021), Anchor (`1.0.0`), `anchor-spl` (`1.0.0`), `solana-instructions-sysvar` (`3.0`), `sha2` (`0.10`) | Bond custody, `Ed25519SigVerify` instruction introspection, dispute locking, slashing, dual close & timeout refunds |
| **x402 & Verification SDK** | TypeScript (`5.3`), `@solana/web3.js` (`1.98`), `@solana/spl-token` (`0.4`), `@anchor-lang/core` (`1.2`), `ajv` (`8.x`), `bs58` (`6.0`) | HTTP 402 V2 challenge/verification, canonical 249-byte little-endian `Receipt` codec, deterministic JSON schema/range/freshness audit |
| **Backend Services** | Node.js (20+), Express (`4.19`), `tweetnacl` / native `crypto` | x402 V2 provider endpoints, hosted test proxy (`/providers/hosted/:wallet`), metadata registry, Ed25519 community voting, gated arbiter portal |
| **Frontend Dashboard** | Next.js (`14.2.15`, App Router), React (`18.3`), Tailwind CSS (`3.4`), Solana Wallet Adapter (`@solana/wallet-adapter-react` `0.15`), Space Grotesk & JetBrains Mono (`@fontsource`) | Editorial dark UI across 7 workspaces: Live Playground, Providers, Register Provider, Community Disputes, Timeline, Architecture, and Arbiter Portal |
| **Testing & Tooling** | Mocha (`10.2`), Chai (`4.3`), `ts-node`, Cargo / Anchor BPF | Canonical receipt vector tests, verifier & freshness unit specs, voting/arbiter API auth specs, 26+ program & E2E tests |

---

## System Architecture

```mermaid
sequenceDiagram
    autonumber
    actor Buyer as Buyer / Dashboard
    participant Provider as Provider API
    participant Chain as Justice402 Program
    actor Governance as Voters / Arbiter

    Note over Provider,Chain: 1. Setup and Collateralization
    Provider->>Chain: register_provider(bond_amount, spec_hash)
    Note over Provider,Chain: Wrapped SOL staked in Vault PDA with committed spec_hash

    Note over Buyer,Provider: 2. Instant x402 V2 Payment and Receipt
    Buyer->>Chain: Pre-flight check (available bond at least 0.01 SOL)
    Buyer->>Provider: GET /weather (or /providers/hosted/wallet)
    Provider-->>Buyer: HTTP 402 with base64 PAYMENT-REQUIRED header
    Buyer->>Chain: Transfer 0.01 SOL and confirm tx
    Buyer->>Provider: Retry request with PAYMENT-SIGNATURE
    Provider->>Chain: Verify tx, v0 ALT keys, blockTime and replay guard
    Provider-->>Buyer: JSON response + signed 249-byte Ed25519 receipt

    Note over Buyer,Chain: 3. Deterministic Audit and Dispute Filing
    Buyer->>Buyer: Audit spec_hash, response_hash, AJV schema, ranges and freshness
    Buyer->>Chain: Ed25519SigVerify ix + open_dispute(receipt, evidence_hash) + deposit
    Note over Chain: Locks claim_amount from provider bond and updates BuyerRecord

    Note over Governance,Chain: 4. Dual Resolution Paths
    alt Arbiter Rules Within 24h
        Governance->>Chain: resolve_dispute(BuyerWins or ProviderWins, ruling_hash)
    else Community Majority After 24h
        Governance->>Provider: Signed Ed25519 votes (non-parties only)
        Buyer->>Chain: buyer_close_dispute(majority_ruling, ruling_hash)
    else Unresolved Past Timeout (24h)
        Buyer->>Chain: claim_timeout() refunds claim_amount and deposit
    end
```

---

## On-Chain Accounts & Program Surface

All state lives in fixed-size PDAs under [`programs/justice402/src/state.rs`](programs/justice402/src/state.rs) and [`programs/justice402/src/lib.rs`](programs/justice402/src/lib.rs):

| Account PDA | Seeds | Size | Responsibility |
| :--- | :--- | :--- | :--- |
| **`Config`** | `["config"]` | `118 B` | Stores global `arbiter`, `usdc_mint` (WSOL on Devnet), `dispute_window`, `resolve_timeout`, `withdraw_delay`, `per_ruling_payout_cap`, `dispute_deposit`, `max_open_disputes_per_buyer`, bumps |
| **`Vault`** | `["vault", config]` | SPL Token Account | Keyless program-owned SPL token vault holding staked bonds and active dispute deposits |
| **`Provider`** | `["provider", wallet]` | `137 B` | Tracks `bond`, `locked`, `spec_hash`, `withdraw_requested_at`, dispute counters, and `total_slashed` |
| **`BuyerRecord`** | `["buyer_record", provider, buyer]` | `13 B` | Enforces per-pair open dispute cap (`max_open_disputes_per_buyer = 3`) to block bond-locking DoS |
| **`Dispute`** | `["dispute", receipt_hash]` | `242 B` | Stores claim, deposit, `status` (`Open`, `BuyerWins`, `ProviderWins`, `TimedOut`), `opened_at`, `evidence_hash`, and `ruling_hash` |

### Instructions
- **Setup & Collateral**: `initialize`, `register_provider`, `top_up`, `request_withdraw`, `withdraw_bond`, `update_config`
- **Disputes & Settlement**: `open_dispute` (with `Ed25519SigVerify` precompile introspection), `resolve_dispute` (Arbiter), `buyer_close_dispute` (Buyer + Arbiter co-sign after 24h community majority), `claim_timeout` (permissionless after `resolve_timeout`)

---

## Key Engineering Highlights

1. **Inline Ed25519 Precompile Introspection (`open_dispute.rs`)**:
   Verifies provider signatures natively via `Ed25519SigVerify111111111111111111111111111` prior to `open_dispute` (`0..current_index`), enforcing `sig_ix_idx == u16::MAX`, `pubkey_ix_idx == u16::MAX`, and `msg_ix_idx == u16::MAX` so signatures cannot spoof bytes from adjacent instructions.
2. **249-Byte Canonical Binary Receipts (`receipt.ts` / `state.rs`)**:
   Fixed little-endian layout prevents JSON serialization ambiguity across TypeScript and Rust and guarantees deterministic SHA-256 `receipt_hash` PDA derivation.
3. **x402 V2 Verification with Versioned `v0` ALTs (`x402.ts`)**:
   Resolves both legacy and Address Lookup Table (`loadedAddresses`) account keys via `getTransaction(..., { maxSupportedTransactionVersion: 0 })`, checks post-minus-pre balances, enforces `MAX_PAYMENT_AGE_SECONDS` (`3600s`), and prevents concurrent replays atomically.
4. **Withdrawal Front-Running & Anti-Griefing Defenses**:
   Two-step delayed bond withdrawal (`request_withdraw` -> `withdraw_delay` -> `withdraw_bond` requiring `locked == 0 && open_disputes == 0`), plus buyer `dispute_deposit` (forfeited to `provider.bond` on `ProviderWins`) and `BuyerRecord` open-dispute caps.
5. **Stack-Safe Anchor Deserialization**:
   Deserialized accounts in dispute and settlement instructions use heap allocation (`Box<Account<...>>`) to stay well under Solana's 4 KB eBPF stack frame limit.

---

## Dashboard & Monorepo Structure

The Next.js 14 dashboard (`dashboard/`) organizes the protocol across 7 workspaces:
- **Playground**: End-to-end 4-step x402 V2 live testbed (wallet connection, pre-flight available bond check, SOL settlement, 249-byte receipt decode + 5-check deterministic spec audit, and `open_dispute` submission).
- **Providers**: Live Devnet bond pool utilization (`available = bond - locked`), wallet/PDA copy controls, and owner bond `top_up`.
- **Register**: Self-serve provider onboarding supporting custom x402 URLs or zero-infra Hosted Test Routes (`/providers/hosted/:wallet`) with client-side SHA-256 `spec_hash` computation.
- **Disputes**: Filterable claim feed, signed neutral voter tallying, 24h buyer vote-close countdown (`buyer_close_dispute`), and `claim_timeout`.
- **Timeline & Architecture**: Execution trace inspector and protocol architecture walkthrough.
- **Arbiter**: Challenge-signed, `ARBITER_PORTAL_PASSWORD`-gated workbench with deterministic evidence audit preview and on-chain `resolve_dispute`.

| Workspace Path | Responsibility |
| :--- | :--- |
| `programs/justice402` | Anchor Solana smart contract |
| `packages/anchor-client` | Shared TypeScript PDA helpers & canonical 249-byte `Receipt` codec |
| `packages/x402-svm` | Solana x402 V2 client & payment scheme utilities |
| `services/provider-api` | Express x402 endpoints, hosted routes, provider registry, voting & arbiter routers |
| `services/arbiter` | Deterministic off-chain verifier (`AJV`, range & freshness checks) + CLI arbiter |
| `services/buyer-agent` | Autonomous agent client with pre-flight provider bond policy |
| `dashboard` | Next.js 14 frontend with Solana Wallet Adapter |

---

## Trust Assumptions & Current Limitations

> [!IMPORTANT]
> - **Co-Signed Arbiter Attestation**: Within the 24h `resolve_timeout`, the portal arbiter (authenticated via Ed25519 wallet signature + `ARBITER_PORTAL_PASSWORD`) can settle disputes directly. For `buyer_close_dispute` after 24h, the arbiter co-signs to attest the community majority on-chain rather than verifying all voter signatures inside eBPF.
> - **Arbiter Liveness Escape Hatch**: If a dispute remains `Open` once `resolve_timeout` (`86,400s` on Devnet) elapses, any wallet can execute `claim_timeout` permissionlessly to refund the buyer without incrementing `total_slashed`.
> - **Clock Skew Tolerance**: `open_dispute` permits receipt timestamps up to `60s` (`MAX_PERMITTED_CLOCK_SKEW`) ahead of `Clock::unix_timestamp`.
> - **Immutable Spec per Account**: Updating a `spec_hash` requires registering a new provider wallet PDA.
> - **Single-Instance Off-Chain State**: In-memory `usedSignatures` and JSON-backed vote/evidence caches target single-instance deployments; horizontal scaling requires backing them with Redis/Postgres.

---

## Documentation Directory

- [**docs/DESIGN_DECISIONS.md**](docs/DESIGN_DECISIONS.md) — Architecture trade-offs, security model, and invariants
- [**docs/CODE_WALKTHROUGH.md**](docs/CODE_WALKTHROUGH.md) — Line-by-line audit of program constraints, PDAs, and error codes
- [**docs/DEPLOY.md**](docs/DEPLOY.md) — Solana Devnet program deployment & verification guide
- [**docs/HOSTING.md**](docs/HOSTING.md) — Backend hosting and production environment configuration
- [**docs/RECEIPT.md**](docs/RECEIPT.md) — Binary 249-byte receipt layout and shared test vectors
- [**docs/DEMO_RUN.md**](docs/DEMO_RUN.md) — Executed Devnet demo run and Explorer transaction links

---

## Quickstart & Local Development

### Prerequisites
- **Node.js 20+** and **npm**
- **Solana CLI & Anchor CLI** *(only required to rebuild or redeploy the Rust program)*

### Install, Build & Verify

```bash
# 1. Install workspace and dashboard dependencies
npm install
npm install --prefix dashboard

# 2. Build shared SDK packages & run typecheck
npm run build:packages
npm run typecheck

# 3. Run unit, integration, and E2E tests
npm test                  # Canonical 249-byte receipt vector suite
npm run test:unit         # Receipt, verifier, and community voting / arbiter gating specs
npm run test:integration  # Anchor program test suite
npm run test:e2e          # End-to-end x402 payment + dispute flow tests
```

### Run Locally

```bash
# Terminal 1: Start Provider, Registry, Voting & Arbiter API (http://127.0.0.1:3402)
npm run start:provider

# Terminal 2: Start Next.js Dashboard (http://localhost:3000)
npm run dashboard:dev
```

### Devnet Initialization & Demo Scripts

```bash
npm run init:devnet       # Idempotently initialize Devnet Config & Vault PDAs
npm run seed:devnet       # Register & seed Honest, Lying, and Subtle providers
npm run demo:devnet       # Execute live Devnet x402 call, spec audit, and dispute settlement
```

### Key Environment Variables

| Variable | Component | Purpose |
| :--- | :--- | :--- |
| `SOLANA_RPC_URL` | API / Scripts | Solana RPC URL (defaults to `https://api.devnet.solana.com`) |
| `ARBITER_PORTAL_WALLET` | Provider API | Public key authorized to unlock `/arbiter` |
| `ARBITER_PORTAL_PASSWORD` | Provider API | Server-side password verified alongside the wallet signature challenge |
| `DASHBOARD_ORIGIN` | Provider API | Allowed CORS origin for the frontend dashboard |
| `NEXT_PUBLIC_PROVIDER_API_URL` | Dashboard | Base URL of the Provider / Voting API (defaults to `http://127.0.0.1:3402`) |
| `NEXT_PUBLIC_SOLANA_RPC_URL` | Dashboard | Optional browser RPC URL (dashboard also toggles Localnet / Devnet) |
