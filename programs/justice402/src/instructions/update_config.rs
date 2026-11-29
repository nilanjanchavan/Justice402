use anchor_lang::prelude::*;
use crate::state::Config;
use crate::errors::JusticeError;
use crate::instructions::initialize::{
    MAX_DISPUTE_WINDOW,
    MAX_RESOLVE_TIMEOUT,
    MAX_WITHDRAW_DELAY,
};

#[derive(Accounts)]
pub struct UpdateConfig<'info> {
    pub arbiter: Signer<'info>,

    #[account(
        mut,
        seeds = [b"config"],
        bump = config.bump,
    )]
    pub config: Account<'info, Config>,
}

/// Allows the configured arbiter to update protocol timing parameters on an active Config PDA.
pub fn handle_update_config(
    ctx: Context<UpdateConfig>,
    dispute_window: Option<i64>,
    resolve_timeout: Option<i64>,
    withdraw_delay: Option<i64>,
) -> Result<()> {
    require_keys_eq!(
        ctx.accounts.arbiter.key(),
        ctx.accounts.config.arbiter,
        JusticeError::UnauthorizedArbiter
    );

    let config = &mut ctx.accounts.config;

    if let Some(dw) = dispute_window {
        require!(dw > 0 && dw <= MAX_DISPUTE_WINDOW, JusticeError::InvalidConfig);
        config.dispute_window = dw;
    }

    if let Some(rt) = resolve_timeout {
        require!(rt > 0 && rt <= MAX_RESOLVE_TIMEOUT, JusticeError::InvalidConfig);
        config.resolve_timeout = rt;
    }

    if let Some(wd) = withdraw_delay {
        require!(wd >= 0 && wd <= MAX_WITHDRAW_DELAY, JusticeError::InvalidConfig);
        config.withdraw_delay = wd;
    }

    Ok(())
}

