use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};
use crate::state::{BuyerRecord, Config, Dispute, DisputeStatus, Provider, Ruling};
use crate::events::DisputeResolved;
use crate::errors::JusticeError;

#[derive(Accounts)]
pub struct ResolveDispute<'info> {
    pub arbiter: Signer<'info>,

    pub config: Box<Account<'info, Config>>,

    #[account(
        mut,
        seeds = [b"dispute", dispute.receipt_hash.as_ref()],
        bump = dispute.bump,
    )]
    pub dispute: Box<Account<'info, Dispute>>,

    #[account(
        mut,
        seeds = [b"provider", provider.wallet.as_ref()],
        bump = provider.bump,
    )]
    pub provider: Box<Account<'info, Provider>>,

    #[account(
        mut,
        seeds = [b"buyer_record", provider.wallet.as_ref(), dispute.buyer.as_ref()],
        bump = buyer_record.bump,
    )]
    pub buyer_record: Box<Account<'info, BuyerRecord>>,

    #[account(
        mut,
        seeds = [b"vault", config.key().as_ref()],
        bump = config.vault_bump,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
    )]
    pub buyer_token_account: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct BuyerCloseDispute<'info> {
    pub buyer: Signer<'info>,

    pub arbiter: Signer<'info>,

    pub config: Box<Account<'info, Config>>,

    #[account(
        mut,
        seeds = [b"dispute", dispute.receipt_hash.as_ref()],
        bump = dispute.bump,
    )]
    pub dispute: Box<Account<'info, Dispute>>,

    #[account(
        mut,
        seeds = [b"provider", provider.wallet.as_ref()],
        bump = provider.bump,
    )]
    pub provider: Box<Account<'info, Provider>>,

    #[account(
        mut,
        seeds = [b"buyer_record", provider.wallet.as_ref(), dispute.buyer.as_ref()],
        bump = buyer_record.bump,
    )]
    pub buyer_record: Box<Account<'info, BuyerRecord>>,

    #[account(
        mut,
        seeds = [b"vault", config.key().as_ref()],
        bump = config.vault_bump,
    )]
    pub vault: Box<Account<'info, TokenAccount>>,

    #[account(
        mut,
        token::mint = config.usdc_mint,
    )]
    pub buyer_token_account: Box<Account<'info, TokenAccount>>,

    pub token_program: Program<'info, Token>,
}

/// Shared settlement helper used by both arbiter rulings (`resolve_dispute`)
/// and community vote settlements closed by the buyer (`buyer_close_dispute`).
fn apply_ruling_settlement<'info>(
    config: &Account<'info, Config>,
    dispute: &mut Account<'info, Dispute>,
    provider: &mut Account<'info, Provider>,
    buyer_record: &mut Account<'info, BuyerRecord>,
    vault: &Account<'info, TokenAccount>,
    buyer_token_account: &Account<'info, TokenAccount>,
    token_program: &Program<'info, Token>,
    ruling: Ruling,
    ruling_hash: [u8; 32],
    now: i64,
) -> Result<()> {
    let claim_amount = dispute.claim_amount;
    let deposit_amount = dispute.deposit_amount;
    let payout: u64;

    provider.open_disputes = provider.open_disputes
        .checked_sub(1)
        .ok_or(JusticeError::MathOverflow)?;

    buyer_record.open_disputes = buyer_record.open_disputes
        .checked_sub(1)
        .ok_or(JusticeError::MathOverflow)?;

    match ruling {
        Ruling::BuyerWins => {
            require_keys_eq!(
                buyer_token_account.owner,
                dispute.buyer,
                JusticeError::UnauthorizedBuyer
            );

            // Buyer receives refund of claim_amount from provider bond PLUS refund of their deposit
            payout = claim_amount
                .checked_add(deposit_amount)
                .ok_or(JusticeError::MathOverflow)?;

            let config_key = config.key();
            let vault_bump = config.vault_bump;
            let signer_seeds: &[&[&[u8]]] = &[&[
                b"vault",
                config_key.as_ref(),
                &[vault_bump],
            ]];

            let cpi_accounts = Transfer {
                from: vault.to_account_info(),
                to: buyer_token_account.to_account_info(),
                authority: vault.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                token_program.key(),
                cpi_accounts,
                signer_seeds,
            );
            token::transfer(cpi_ctx, payout)?;

            provider.bond = provider.bond
                .checked_sub(claim_amount)
                .ok_or(JusticeError::MathOverflow)?;
            provider.locked = provider.locked
                .checked_sub(claim_amount)
                .ok_or(JusticeError::MathOverflow)?;

            provider.disputes_buyer_won = provider.disputes_buyer_won
                .checked_add(1)
                .ok_or(JusticeError::MathOverflow)?;
            provider.total_slashed = provider.total_slashed
                .checked_add(claim_amount)
                .ok_or(JusticeError::MathOverflow)?;

            dispute.status = DisputeStatus::BuyerWins;
        }
        Ruling::ProviderWins => {
            payout = 0;

            // Provider wins: unlock bond, and buyer's deposit is forfeited to provider's bond
            provider.locked = provider.locked
                .checked_sub(claim_amount)
                .ok_or(JusticeError::MathOverflow)?;

            if deposit_amount > 0 {
                provider.bond = provider.bond
                    .checked_add(deposit_amount)
                    .ok_or(JusticeError::MathOverflow)?;
            }

            provider.disputes_provider_won = provider.disputes_provider_won
                .checked_add(1)
                .ok_or(JusticeError::MathOverflow)?;

            dispute.status = DisputeStatus::ProviderWins;
        }
    }

    dispute.ruling_hash = ruling_hash;

    emit!(DisputeResolved {
        receipt_hash: dispute.receipt_hash,
        buyer: dispute.buyer,
        provider: dispute.provider,
        status: dispute.status,
        ruling_hash,
        payout,
        resolved_at: now,
    });

    Ok(())
}

pub fn handle_resolve_dispute(
    ctx: Context<ResolveDispute>,
    ruling: Ruling,
    ruling_hash: [u8; 32],
) -> Result<()> {
    let clock = Clock::get()?;

    require_keys_eq!(ctx.accounts.arbiter.key(), ctx.accounts.config.arbiter, JusticeError::UnauthorizedArbiter);
    require!(ctx.accounts.dispute.status == DisputeStatus::Open, JusticeError::DisputeNotOpen);
    require_keys_eq!(ctx.accounts.dispute.provider, ctx.accounts.provider.wallet, JusticeError::WrongSigner);

    let timeout_deadline = ctx.accounts.dispute.opened_at
        .checked_add(ctx.accounts.config.resolve_timeout)
        .ok_or(JusticeError::MathOverflow)?;
    require!(clock.unix_timestamp < timeout_deadline, JusticeError::ResolveTimeoutElapsed);

    apply_ruling_settlement(
        &ctx.accounts.config,
        &mut ctx.accounts.dispute,
        &mut ctx.accounts.provider,
        &mut ctx.accounts.buyer_record,
        &ctx.accounts.vault,
        &ctx.accounts.buyer_token_account,
        &ctx.accounts.token_program,
        ruling,
        ruling_hash,
        clock.unix_timestamp,
    )
}

/// Allows the dispute's buyer (co-signed by the configured arbiter committing the
/// verified community vote outcome) to close an open dispute once the minimum
/// waiting period (`config.resolve_timeout`, 1 day on Devnet) has elapsed.
pub fn handle_buyer_close_dispute(
    ctx: Context<BuyerCloseDispute>,
    ruling: Ruling,
    ruling_hash: [u8; 32],
) -> Result<()> {
    let clock = Clock::get()?;

    require_keys_eq!(ctx.accounts.buyer.key(), ctx.accounts.dispute.buyer, JusticeError::UnauthorizedBuyer);
    require_keys_eq!(ctx.accounts.arbiter.key(), ctx.accounts.config.arbiter, JusticeError::UnauthorizedArbiter);
    require!(ctx.accounts.dispute.status == DisputeStatus::Open, JusticeError::DisputeNotOpen);
    require_keys_eq!(ctx.accounts.dispute.provider, ctx.accounts.provider.wallet, JusticeError::WrongSigner);

    let unlock_at = ctx.accounts.dispute.opened_at
        .checked_add(ctx.accounts.config.resolve_timeout)
        .ok_or(JusticeError::MathOverflow)?;
    require!(clock.unix_timestamp >= unlock_at, JusticeError::TimeoutNotReached);

    apply_ruling_settlement(
        &ctx.accounts.config,
        &mut ctx.accounts.dispute,
        &mut ctx.accounts.provider,
        &mut ctx.accounts.buyer_record,
        &ctx.accounts.vault,
        &ctx.accounts.buyer_token_account,
        &ctx.accounts.token_program,
        ruling,
        ruling_hash,
        clock.unix_timestamp,
    )
}
