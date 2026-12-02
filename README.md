# Justice402: Post-Payment Insurance for x402 APIs on Solana

> **30-Second Summary**: HTTP [x402](https://x402.org) APIs settle payments instantly and irreversibly. But what happens when a paid API returns corrupted data, out-of-range numbers, or stale timestamps? **Justice402 provides on-chain post-payment insurance—not slow pre-escrow.** Providers stake collateral into a Solana vault PDA and commit to an immutable `spec_hash`. Every paid response includes a canonical 249-byte Ed25519 receipt. If data violates the committed spec, buyers open an on-chain dispute within the dispute window, settled via either the **Password-Gated Arbiter Portal**, **Community Majority Voting (after 1 day)**, or a **Permissionless Timeout Refund**.

---

## Live Deployments & Proof

- **Solana Devnet Program**: [`D8uK7oT6f1pcZzK2Dq1NhL7wdNp51sS5ZhuNy4wf8WYD`](https://explorer.solana.com/address/D8uK7oT6f1pcZzK2Dq1NhL7wdNp51sS5ZhuNy4wf8WYD?cluster=devnet) *(Settled via SPL Vault in Wrapped SOL)*
- **GitHub Repository**: [https://github.com/nilanjanchavan/Justice402](https://github.com/nilanjanchavan/Justice402)
- **Live Devnet Demo Run Proof**: [`docs/DEMO_RUN.md`](docs/DEMO_RUN.md) & [`docs/demo-run.json`](docs/demo-run.json)
- **Web Dashboard & Backend API**: Next.js 14 dashboard (`dashboard/`, deployable on Vercel via `NEXT_PUBLIC_PROVIDER_API_URL`) backed by the Express Provider, Community Voting & Arbiter API (`services/provider-api/`, deployable on Render)

---

## Protocol Architecture

```mermaid
sequenceDiagram
    autonumber
    actor Buyer as Buyer / Dashboard
    participant Provider as Provider API & Registry
    participant Chain as Solana (Justice402 + SPL Vault)
    actor Community as Neutral Voters / Arbiter Portal

    Note over Provider,Chain: 1. Setup & Collateralization
    Provider->>Chain: register_provider(bond_amount, spec_hash)
    Note over Provider,Chain: Wrapped SOL bond staked in Vault PDA; spec_hash committed

    Note over Buyer,Provider: 2. Instant x402 V2 Payment & Receipt
    Buyer->>Chain: Pre-flight check (available bond = bond - locked >= 0.01 SOL)
    Buyer->>Provider: GET /weather (or /providers/hosted/:wallet)
    Provider-->>Buyer: HTTP 402 + base64 PAYMENT-REQUIRED header
    Buyer->>Chain: Transfer 0.01 SOL & confirm tx
    Buyer->>Provider: Retry request with PAYMENT-SIGNATURE
    Provider->>Chain: Verify tx, v0 ALT account keys, blockTime & replay guard
    Provider-->>Buyer: JSON payload + canonical 249-byte Ed25519 receipt

    Note over Buyer,Chain: 3. Deterministic Audit & On-Chain Dispute
    Buyer->>Buyer: Audit spec_hash, response_hash, AJV schema, ranges & freshness
    Buyer->>Chain: Ed25519SigVerify ix + open_dispute(receipt, evidence_hash) + deposit
    Note over Chain: Locks claim_amount from provider.bond & increments BuyerRecord

    Note over Community,Chain: 4. Dual Settlement Paths
    alt Path A: Arbiter Settles (< 24h)
        Community->>Chain: resolve_dispute(BuyerWins / ProviderWins, ruling_hash)
    else Path B: Community Majority (>= 24h)
        Community->>Provider: Signed Ed25519 community votes (non-parties only)
        Buyer->>Chain: buyer_close_dispute(majority_ruling, ruling_hash)
    else Path C: Timeout Escape Hatch (>= 24h)
        Buyer->>Chain: claim_timeout() (permissionless refund)
    end
```

---

## Core Product Mechanics

1. **Insurance, Not Escrow**:
   Honest HTTP x402 payments settle directly to the provider with zero escrow latency or lockup per request. Only disputed claims lock bond (`provider.locked += claim_amount`).
2. **SPL Vault Bond Pool (Wrapped SOL on Devnet)**:
   Providers stake collateral into the keyless `["vault", config]` PDA via `register_provider` and `top_up`. Withdrawals require a two-step delay (`request_withdraw` -> `withdraw_delay` -> `withdraw_bond`) and `open_disputes == 0` so providers cannot front-run incoming disputes.
3. **Canonical 249-Byte Ed25519 Receipts**:
   Little-endian deterministic receipts (`packages/anchor-client/src/receipt.ts` & `programs/justice402/src/state.rs`) bind `version`, `provider`, `buyer`, `spec_hash`, `request_hash`, `response_hash`, 64-byte `payment_reference` tx signature, `price`, `timestamp`, and `nonce`.
4. **Native Ed25519 Instruction Introspection**:
   `open_dispute` inspects the transaction's `Instructions` sysvar (`0..current_index`) for a matching `Ed25519SigVerify` instruction while enforcing `u16::MAX` inline index bounds so cross-instruction data cannot be spoofed.
5. **x402 V2 Settlement Verification**:
   `services/provider-api/src/x402.ts` issues `PAYMENT-REQUIRED` headers, checks `getTransaction(..., { maxSupportedTransactionVersion: 0 })` including Versioned Transaction Address Lookup Tables (`loadedAddresses`), enforces `MAX_PAYMENT_AGE_SECONDS` (1 hour), and guards against replay via `usedSignatures`.
6. **Anti-Griefing Protections**:
   Buyers stake a `dispute_deposit` (0.01 SOL on Devnet — returned on `BuyerWins` / `TimedOut`, forfeited into `provider.bond` on `ProviderWins`), and `BuyerRecord` (`["buyer_record", provider, buyer]`) caps simultaneous open disputes per buyer/provider pair (`max_open_disputes_per_buyer = 3`).
7. **Dual Dispute Resolution + Timeout Refund**:
   - **Arbiter Workbench**: Password + Ed25519 signature-gated portal settles open disputes within `resolve_timeout` (`86,400s` / 24h on Devnet) after auditing evidence against `spec_hash`.
   - **Community Voting & Buyer Majority Close**: Non-party wallets submit signed Ed25519 votes (`Buyer` vs `Provider`); once the 24h wait passes and a non-tied majority exists, the buyer triggers `buyer_close_dispute`.
   - **Permissionless Timeout**: Anyone can invoke `claim_timeout` once `resolve_timeout` elapses, refunding `claim_amount + deposit_amount` to the buyer without inflating `total_slashed`.

---

## Dashboard & Monorepo Structure

The Next.js 14 web app (`dashboard/`) features a pitch-black monochrome editorial interface with hover/focus progressive disclosure across 7 workspaces:

- **Playground (`PlaygroundTab.tsx`)**: End-to-end 4-step x402 V2 live testbed (wallet connection, pre-flight insured-bond check, HTTP 402 payment, 249-byte receipt decoding + 5-point deterministic spec audit, and `open_dispute` submission).
- **Providers**: Live Devnet bond coverage bars, wallet/PDA copy controls, and owner `top_up` controls.
- **Register (`RegisterProviderTab.tsx`)**: Connect wallet, configure custom x402 endpoints or hosted demo routes (`/providers/hosted/:wallet`), hash JSON specs client-side via SHA-256, and sign `register_provider`.
- **Disputes**: Claim history, real-time community vote tallies, signed voter governance, 1-day countdown & buyer majority settlement (`buyer_close_dispute`), and `claim_timeout`.
- **Timeline & Architecture**: Step-by-step execution traces and core protocol breakdown cards.
- **Arbiter (`ArbiterTab.tsx`)**: Challenge-signed, `ARBITER_PORTAL_PASSWORD`-protected portal with server-cached evidence audit preview and on-chain `resolve_dispute` execution.

### Workspace Layout

| Directory | Purpose |
| :--- | :--- |
| `programs/justice402` | Anchor Solana program (`initialize`, `register_provider`, `top_up`, `open_dispute`, `resolve_dispute`, `buyer_close_dispute`, `claim_timeout`, `request_withdraw`, `withdraw_bond`, `update_config`) |
| `packages/anchor-client` | TypeScript PDA helpers and canonical 249-byte `Receipt` codec |
| `packages/x402-svm` | Solana x402 V2 client/payment helpers |
| `services/provider-api` | Express server: x402 endpoints, hosted test routes, provider metadata registry, signed community voting router, and password-gated arbiter router |
| `services/arbiter` | Standalone CLI arbiter & deterministic spec verifier (`AJV` schema, numeric ranges, freshness) |
| `services/buyer-agent` | Automated x402 buyer agent with pre-flight bond/slash policy checks |
| `dashboard` | Next.js 14 App Router frontend + Wallet Adapter integration |

---

## Trust Assumptions & Current Limitations

> [!IMPORTANT]
> - **Co-Signed Arbiter Verification**: Within the 24h `resolve_timeout`, the arbiter wallet (gated server-side via Ed25519 challenge + `ARBITER_PORTAL_PASSWORD`) can rule directly. For `buyer_close_dispute` after 24h, the backend arbiter co-signs to attest the community vote majority on-chain rather than verifying off-chain voter signatures inside eBPF.
> - **Arbiter Liveness Escape Hatch**: If neither arbiter settlement nor community vote settlement executes within `resolve_timeout` (24h on Devnet), any wallet can trigger `claim_timeout` permissionlessly.
> - **Clock Drift Tolerance**: On-chain receipt timestamps allow up to `60s` (`MAX_PERMITTED_CLOCK_SKEW`) ahead of `Clock::unix_timestamp`.
> - **Immutable `spec_hash` per Provider**: Each `Provider` PDA binds one immutable `spec_hash`; updating a spec requires registering a new provider wallet PDA.
> - **Single-Instance Persistence**: `usedSignatures` (in-memory `Map`) and community vote tallies/evidence caches (disk JSON) target single-instance deployments; horizontal scaling requires backing them with Redis/Postgres.

---

## Documentation Directory

- [**docs/DESIGN_DECISIONS.md**](docs/DESIGN_DECISIONS.md) — Architecture choices, bond vs. escrow trade-offs, and invariants.
- [**docs/CODE_WALKTHROUGH.md**](docs/CODE_WALKTHROUGH.md) — Instruction-by-instruction audit of constraints, PDAs, and error codes.
- [**docs/DEPLOY.md**](docs/DEPLOY.md) — Devnet deployment guide with reproducible builds.
- [**docs/HOSTING.md**](docs/HOSTING.md) — Provider API production hosting & environment configuration.
- [**docs/RECEIPT.md**](docs/RECEIPT.md) — Canonical 249-byte receipt field layout and test vectors.
- [**docs/DEMO_RUN.md**](docs/DEMO_RUN.md) — Verified Devnet transaction log and explorer proof.

---

## Quickstart & Local Development

### Prerequisites
- Node.js 20+ and npm
- Solana CLI & Anchor CLI (only needed if rebuilding/redeploying `programs/justice402`)

### Setup, Build & Test

```bash
# 1. Install dependencies (root workspaces + Next.js dashboard)
npm install
npm install --prefix dashboard

# 2. Build shared TypeScript packages & run typecheck
npm run build:packages
npm run typecheck

# 3. Run verification suites
npm test                  # Canonical 249-byte receipt vector tests
npm run test:unit         # Receipt, verifier, and community-voting / arbiter-gating tests
npm run test:integration  # Anchor program test suite
npm run test:e2e          # End-to-end x402 + dispute flow tests
```

### Running Services Locally

```bash
# Terminal 1: Start Provider, Registry, Voting & Arbiter API (default port 3402)
npm run start:provider

# Terminal 2: Start Next.js Dashboard (http://localhost:3000)
npm run dashboard:dev
```

### Devnet Setup & Demo Scripts

```bash
npm run init:devnet       # Idempotently initialize Devnet Config & Vault PDAs
npm run seed:devnet       # Register & fund demo providers (Honest, Lying, Subtle)
npm run demo:devnet       # Execute live Devnet x402 purchase, audit, and dispute flow
```

### Key Environment Variables

| Variable | Component | Purpose |
| :--- | :--- | :--- |
| `SOLANA_RPC_URL` | API / Scripts | Solana RPC endpoint (defaults to Devnet `https://api.devnet.solana.com`) |
| `ARBITER_PORTAL_WALLET` | Provider API | Public key authorized to unlock the `/arbiter` portal |
| `ARBITER_PORTAL_PASSWORD` | Provider API | Server-side secret required alongside wallet challenge signature |
| `DASHBOARD_ORIGIN` | Provider API | Allowed CORS origin for browser requests |
| `NEXT_PUBLIC_PROVIDER_API_URL` | Dashboard | Base URL of the Provider / Voting API (defaults to `http://127.0.0.1:3402`) |
| `NEXT_PUBLIC_SOLANA_RPC_URL` | Dashboard | Optional browser RPC override (dashboard toggles Localnet / Devnet) |
