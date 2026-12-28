//! # Vault with lender protections
//!
//! The successor to `contracts/capital`. Tills and the Factory call it the
//! same way, so neither changes. What it adds for lenders:
//!
//! * **Approval.** A shop can borrow only after the admin approves it. Sales
//!   can be faked by paying your own till; a new wallet can't fake approval.
//! * **Growing limits.** A first advance is small. After that a shop can draw
//!   up to twice the largest advance it repaid on time.
//! * **Exposure caps.** One shop, and all shops together, can only hold a set
//!   share of the vault.
//! * **Safety reserve.** Part of each fee is set aside and pays for losses
//!   before lenders do. Anyone can add to it. Nobody can take it out.
//! * **Late rules.** A shop that stops repaying is flagged, then written off.
//!   Anyone can do either once the time has passed, and the shop still owes.
//!
//! ## Accounting
//! `total_assets = cash + receivable`. The reserve and flagged (`at_risk`)
//! advances are left out. Cash is counted by the vault itself, so tokens sent
//! to it directly don't move the share price.
//!
//! Lenders leave at `total_assets` but join at `total_assets + at_risk`.
//! Leaving doesn't dodge a loss that is already flagged, and joining doesn't
//! buy a share of someone else's recovery at a discount.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env,
};
use tillfront_interfaces::{TillClient, BPS};

const DAY_IN_LEDGERS: u32 = 17_280;
const INSTANCE_BUMP: u32 = 30 * DAY_IN_LEDGERS;
const INSTANCE_THRESHOLD: u32 = INSTANCE_BUMP - DAY_IN_LEDGERS;
const PERSISTENT_BUMP: u32 = 120 * DAY_IN_LEDGERS;
const PERSISTENT_THRESHOLD: u32 = PERSISTENT_BUMP - 7 * DAY_IN_LEDGERS;
/// Repayments only restart the late clock once they add up to 1% of the debt,
/// so a shop can't stay current by sending dust.
const MIN_PROGRESS_BPS: i128 = 100;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum VaultError {
    // 1 to 12 mean the same as in `contracts/capital`.
    InvalidAmount = 1,
    InvalidConfig = 2,
    NotRegistered = 3,
    AlreadyRegistered = 4,
    AdvanceOpen = 5,
    NoAdvance = 6,
    OverLimit = 7,
    InsufficientLiquidity = 8,
    InsufficientShares = 9,
    Blocked = 10,
    Overpayment = 11,
    FactoryNotSet = 12,
    NotApproved = 13,
    NotLate = 14,
    FactoryAlreadySet = 15,
    /// Every lender's money is lost. New deposits would only pay for it.
    VaultEmpty = 16,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Config {
    /// Flat fee charged on an advance, in bps of the principal.
    pub fee_bps: u32,
    /// Share of each incoming till payment that goes to repayment, in bps.
    pub repay_bps: u32,
    /// Advance limit as a share of sales over `window_periods`, in bps.
    pub limit_bps: u32,
    /// Number of sales periods (including the current one) used for underwriting.
    pub window_periods: u32,
    /// Minimum number of periods with sales inside the window to qualify.
    pub min_active_periods: u32,
    /// Absolute cap on a single advance.
    pub max_advance: i128,
    /// Cap on a shop's first advance.
    pub first_advance: i128,
    /// An advance must stay open this long before repaying it raises the limit.
    pub trust_after_secs: u64,
    /// Most of the vault that one shop can hold, in bps.
    pub max_shop_bps: u32,
    /// Most of the vault that can be lent out at once, in bps. 0 stops new advances.
    pub max_lent_bps: u32,
    /// Share of each fee that goes to the safety reserve, in bps.
    pub reserve_bps: u32,
    /// Fees stop filling the reserve once it reaches this share of the vault, in bps.
    pub reserve_target_bps: u32,
    /// Without a real repayment for this long, an advance is late.
    pub late_after_secs: u64,
    /// Without a real repayment for this long, anyone can write it off.
    pub write_off_after_secs: u64,
}

#[contracttype]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Standing {
    Open = 0,
    Late = 1,
    WrittenOff = 2,
}

/// An advance that hasn't been repaid in full.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Advance {
    pub principal: i128,
    pub fee: i128,
    pub repaid: i128,
    pub started_at: u64,
    /// Last time repayments added up to real progress.
    pub paid_at: u64,
    /// `repaid` at `paid_at`.
    pub paid_mark: i128,
    pub standing: Standing,
    /// Written-off principal that lenders haven't got back yet.
    pub lender_loss: i128,
    /// Written-off principal that the reserve paid and hasn't got back yet.
    pub reserve_loss: i128,
}

/// Per-till record kept by the vault.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct TillRecord {
    /// Advances repaid in full.
    pub completed: u32,
    /// Set when an advance was written off; blocks new advances.
    pub blocked: bool,
    /// The admin has checked this shop.
    pub approved: bool,
    /// Largest advance repaid on time.
    pub best_repaid: i128,
}

/// Every cap on a till's next advance. The lowest one is its limit.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Terms {
    pub limit: i128,
    /// Share of recent sales (0 without enough active periods).
    pub by_sales: i128,
    /// What its repayment record allows.
    pub by_record: i128,
    /// What one shop may hold, and what is left to lend overall.
    pub by_vault: i128,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Token,
    Factory,
    Config,
    TotalShares,
    Cash,
    Receivable,
    AtRisk,
    Reserve,
    Shares(Address),
    Till(Address),
    Advance(Address),
}

#[contractevent(topics = ["deposit"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposited {
    #[topic]
    pub lp: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent(topics = ["withdraw"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrew {
    #[topic]
    pub lp: Address,
    pub amount: i128,
    pub shares: i128,
}

#[contractevent(topics = ["reviewed"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reviewed {
    #[topic]
    pub till: Address,
    pub approved: bool,
}

#[contractevent(topics = ["advance"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AdvanceIssued {
    #[topic]
    pub till: Address,
    pub merchant: Address,
    pub principal: i128,
    pub fee: i128,
}

#[contractevent(topics = ["repayment"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Repayment {
    #[topic]
    pub till: Address,
    pub amount: i128,
    pub remaining: i128,
}

#[contractevent(topics = ["repaid_in_full"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RepaidInFull {
    #[topic]
    pub till: Address,
    pub principal: i128,
    pub fee: i128,
}

#[contractevent(topics = ["late"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Late {
    #[topic]
    pub till: Address,
    pub remaining: i128,
}

#[contractevent(topics = ["written_off"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WrittenOff {
    #[topic]
    pub till: Address,
    /// Unpaid principal that lenders lose.
    pub principal_lost: i128,
    /// Unpaid principal that the reserve paid for.
    pub covered: i128,
    /// What the shop still owes, fee included.
    pub remaining: i128,
}

#[contractevent(topics = ["reserve_added"])]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveAdded {
    #[topic]
    pub from: Address,
    pub amount: i128,
}

#[contract]
pub struct Vault;

#[contractimpl]
impl Vault {
    pub fn __constructor(env: Env, admin: Address, token: Address, config: Config) {
        validate_config(&env, &config);
        let s = env.storage().instance();
        s.set(&DataKey::Admin, &admin);
        s.set(&DataKey::Token, &token);
        s.set(&DataKey::Config, &config);
        bump_instance(&env);
    }

    // ------------------------------------------------------------------ admin

    /// Links the Factory that deploys tills. Only once: a second factory could
    /// register contracts that aren't our Till.
    pub fn set_factory(env: Env, factory: Address) {
        admin(&env).require_auth();
        bump_instance(&env);
        if env.storage().instance().has(&DataKey::Factory) {
            panic_with_error!(&env, VaultError::FactoryAlreadySet);
        }
        env.storage().instance().set(&DataKey::Factory, &factory);
    }

    pub fn set_config(env: Env, config: Config) {
        admin(&env).require_auth();
        validate_config(&env, &config);
        bump_instance(&env);
        env.storage().instance().set(&DataKey::Config, &config);
    }

    /// Lets a shop borrow, or stops it from borrowing again. Its open advance
    /// carries on either way. A shop that was written off can be approved again
    /// only after it has repaid everything.
    pub fn review(env: Env, till: Address, approved: bool) {
        admin(&env).require_auth();
        bump_instance(&env);
        let mut rec = till_record(&env, &till);
        if approved && rec.blocked {
            if get_advance(&env, &till).is_some() {
                panic_with_error!(&env, VaultError::Blocked);
            }
            rec.blocked = false;
            rec.best_repaid = 0;
        }
        rec.approved = approved;
        set_till_record(&env, &till, &rec);
        Reviewed { till, approved }.publish(&env);
    }

    // -------------------------------------------------------------- late rules

    /// Flags an advance that has gone `late_after_secs` without a real
    /// repayment. Anyone can call it. Its unpaid principal leaves
    /// `total_assets` at once and comes back as the shop repays.
    pub fn flag_late(env: Env, till: Address) {
        bump_instance(&env);
        let mut adv = open_advance(&env, &till);
        if adv.standing != Standing::Open || quiet_secs(&env, &adv) < config(&env).late_after_secs {
            panic_with_error!(&env, VaultError::NotLate);
        }
        flag(&env, &till, &mut adv);
        set_advance(&env, &till, &adv);
    }

    /// Writes off an advance after `write_off_after_secs` without a real
    /// repayment. Anyone can call it. The reserve pays first and lenders bear
    /// the rest. The shop is blocked but still owes the money, and its till
    /// keeps repaying from every sale.
    pub fn write_off(env: Env, till: Address) {
        bump_instance(&env);
        let mut adv = open_advance(&env, &till);
        if adv.standing == Standing::WrittenOff
            || quiet_secs(&env, &adv) < config(&env).write_off_after_secs
        {
            panic_with_error!(&env, VaultError::NotLate);
        }
        if adv.standing == Standing::Open {
            flag(&env, &till, &mut adv);
        }
        let unpaid = adv.principal - principal_repaid(&adv);
        let reserve = get(&env, &DataKey::Reserve);
        let covered = unpaid.min(reserve);
        add(&env, &DataKey::AtRisk, -unpaid);
        add(&env, &DataKey::Reserve, -covered);
        add(&env, &DataKey::Cash, covered);
        adv.standing = Standing::WrittenOff;
        adv.lender_loss = unpaid - covered;
        adv.reserve_loss = covered;
        set_advance(&env, &till, &adv);

        let mut rec = till_record(&env, &till);
        rec.blocked = true;
        rec.approved = false;
        set_till_record(&env, &till, &rec);
        WrittenOff {
            till,
            principal_lost: unpaid - covered,
            covered,
            remaining: left(&adv),
        }
        .publish(&env);
    }

    /// Adds money to the safety reserve for good. It is a gift to lenders.
    pub fn add_reserve(env: Env, from: Address, amount: i128) {
        from.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }
        bump_instance(&env);
        token_client(&env).transfer(&from, &env.current_contract_address(), &amount);
        add(&env, &DataKey::Reserve, amount);
        ReserveAdded { from, amount }.publish(&env);
    }

    // --------------------------------------------------------------------- LPs

    /// LP deposits `amount` of the vault token and receives shares.
    pub fn deposit(env: Env, lp: Address, amount: i128) -> i128 {
        lp.require_auth();
        if amount <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }
        bump_instance(&env);
        let total_shares = get(&env, &DataKey::TotalShares);
        let assets = Self::total_assets(env.clone()) + get(&env, &DataKey::AtRisk);
        let shares = if total_shares == 0 {
            amount
        } else if assets == 0 {
            panic_with_error!(&env, VaultError::VaultEmpty)
        } else {
            amount * total_shares / assets
        };
        if shares <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }
        token_client(&env).transfer(&lp, &env.current_contract_address(), &amount);
        add(&env, &DataKey::Cash, amount);
        add(&env, &DataKey::TotalShares, shares);
        set_shares(&env, &lp, shares_of(&env, &lp) + shares);
        Deposited { lp, amount, shares }.publish(&env);
        shares
    }

    /// LP burns `shares` and receives their value in tokens (cash only).
    pub fn withdraw(env: Env, lp: Address, shares: i128) -> i128 {
        lp.require_auth();
        if shares <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }
        bump_instance(&env);
        let owned = shares_of(&env, &lp);
        if owned < shares {
            panic_with_error!(&env, VaultError::InsufficientShares);
        }
        let amount =
            shares * Self::total_assets(env.clone()) / get(&env, &DataKey::TotalShares);
        if amount > get(&env, &DataKey::Cash) {
            panic_with_error!(&env, VaultError::InsufficientLiquidity);
        }
        set_shares(&env, &lp, owned - shares);
        add(&env, &DataKey::TotalShares, -shares);
        add(&env, &DataKey::Cash, -amount);
        token_client(&env).transfer(&env.current_contract_address(), &lp, &amount);
        Withdrew { lp, amount, shares }.publish(&env);
        amount
    }

    // --------------------------------------------------------------- merchants

    /// Called by the Factory for every till it deploys.
    pub fn register_till(env: Env, till: Address) {
        let factory: Address = env
            .storage()
            .instance()
            .get(&DataKey::Factory)
            .unwrap_or_else(|| panic_with_error!(&env, VaultError::FactoryNotSet));
        factory.require_auth();
        bump_instance(&env);
        if is_registered(&env, &till) {
            panic_with_error!(&env, VaultError::AlreadyRegistered);
        }
        set_till_record(
            &env,
            &till,
            &TillRecord {
                completed: 0,
                blocked: false,
                approved: false,
                best_repaid: 0,
            },
        );
    }

    /// The caps on `till`'s next advance, whether or not it is approved or
    /// already has one open. `limit` is what it can draw right now.
    pub fn terms(env: Env, till: Address) -> Terms {
        if !is_registered(&env, &till) {
            return Terms {
                limit: 0,
                by_sales: 0,
                by_record: 0,
                by_vault: 0,
            };
        }
        let rec = till_record(&env, &till);
        let cfg = config(&env);
        let stats = TillClient::new(&env, &till).sales_stats(&cfg.window_periods);
        let by_sales = if stats.active_periods < cfg.min_active_periods {
            0
        } else {
            stats.total * cfg.limit_bps as i128 / BPS
        };
        let by_record = cfg.first_advance.max(rec.best_repaid * 2).min(cfg.max_advance);

        let assets = Self::total_assets(env.clone());
        let lent = get(&env, &DataKey::Receivable) + get(&env, &DataKey::AtRisk);
        let left_to_lend = (assets * cfg.max_lent_bps as i128 / BPS - lent).max(0);
        let by_vault = (assets * cfg.max_shop_bps as i128 / BPS)
            .min(left_to_lend)
            .min(get(&env, &DataKey::Cash));

        let open = rec.approved && !rec.blocked && get_advance(&env, &till).is_none();
        Terms {
            limit: if open {
                by_sales.min(by_record).min(by_vault)
            } else {
                0
            },
            by_sales,
            by_record,
            by_vault,
        }
    }

    /// How much `till` can draw right now (0 if not eligible).
    pub fn limit(env: Env, till: Address) -> i128 {
        Self::terms(env, till).limit
    }

    /// The merchant who owns `till` draws an advance of `amount`. Paid to the
    /// merchant's own address (not to the till, so it isn't counted as a sale).
    pub fn request_advance(env: Env, till: Address, amount: i128) -> Advance {
        bump_instance(&env);
        // Checked before calling the till: only the factory's tills are known code.
        let rec = till_record(&env, &till);
        let merchant = TillClient::new(&env, &till).merchant();
        merchant.require_auth();
        if rec.blocked {
            panic_with_error!(&env, VaultError::Blocked);
        }
        if get_advance(&env, &till).is_some() {
            panic_with_error!(&env, VaultError::AdvanceOpen);
        }
        if !rec.approved {
            panic_with_error!(&env, VaultError::NotApproved);
        }
        if amount <= 0 {
            panic_with_error!(&env, VaultError::InvalidAmount);
        }
        if amount > Self::limit(env.clone(), till.clone()) {
            panic_with_error!(&env, VaultError::OverLimit);
        }

        let fee = amount * config(&env).fee_bps as i128 / BPS;
        let now = env.ledger().timestamp();
        let adv = Advance {
            principal: amount,
            fee,
            repaid: 0,
            started_at: now,
            paid_at: now,
            paid_mark: 0,
            standing: Standing::Open,
            lender_loss: 0,
            reserve_loss: 0,
        };
        set_advance(&env, &till, &adv);
        add(&env, &DataKey::Cash, -amount);
        add(&env, &DataKey::Receivable, amount);
        token_client(&env).transfer(&env.current_contract_address(), &merchant, &amount);
        AdvanceIssued {
            till,
            merchant,
            principal: amount,
            fee,
        }
        .publish(&env);
        adv
    }

    /// Remaining amount `till` owes (principal + fee - repaid), 0 if none.
    pub fn owed(env: Env, till: Address) -> i128 {
        get_advance(&env, &till).map_or(0, |a| left(&a))
    }

    pub fn repay_bps(env: Env) -> u32 {
        config(&env).repay_bps
    }

    /// Called by a registered till right after it transferred `amount` here.
    pub fn record_repayment(env: Env, till: Address, amount: i128) {
        till.require_auth();
        if !is_registered(&env, &till) {
            panic_with_error!(&env, VaultError::NotRegistered);
        }
        apply_repayment(&env, &till, amount);
    }

    /// Anyone (usually the merchant) can pay down an advance directly.
    pub fn repay(env: Env, from: Address, till: Address, amount: i128) {
        from.require_auth();
        if !is_registered(&env, &till) {
            panic_with_error!(&env, VaultError::NotRegistered);
        }
        if amount > Self::owed(env.clone(), till.clone()) {
            panic_with_error!(&env, VaultError::Overpayment);
        }
        token_client(&env).transfer(&from, &env.current_contract_address(), &amount);
        apply_repayment(&env, &till, amount);
    }

    // ------------------------------------------------------------------ views

    pub fn token(env: Env) -> Address {
        env.storage().instance().get(&DataKey::Token).unwrap()
    }

    pub fn admin(env: Env) -> Address {
        admin(&env)
    }

    pub fn factory(env: Env) -> Option<Address> {
        env.storage().instance().get(&DataKey::Factory)
    }

    pub fn config(env: Env) -> Config {
        config(&env)
    }

    /// Lenders' money: cash plus advances that are being repaid.
    pub fn total_assets(env: Env) -> i128 {
        get(&env, &DataKey::Cash) + get(&env, &DataKey::Receivable)
    }

    /// Lenders' cash. The reserve is not part of it.
    pub fn cash(env: Env) -> i128 {
        get(&env, &DataKey::Cash)
    }

    /// Outstanding principal of advances that are being repaid.
    pub fn receivable(env: Env) -> i128 {
        get(&env, &DataKey::Receivable)
    }

    /// Outstanding principal of flagged advances.
    pub fn at_risk(env: Env) -> i128 {
        get(&env, &DataKey::AtRisk)
    }

    /// Money set aside to pay for losses.
    pub fn reserve(env: Env) -> i128 {
        get(&env, &DataKey::Reserve)
    }

    pub fn total_shares(env: Env) -> i128 {
        get(&env, &DataKey::TotalShares)
    }

    pub fn shares(env: Env, lp: Address) -> i128 {
        shares_of(&env, &lp)
    }

    /// What `lp` would get for its shares at the current share price.
    pub fn value_of(env: Env, lp: Address) -> i128 {
        let total = get(&env, &DataKey::TotalShares);
        if total == 0 {
            return 0;
        }
        shares_of(&env, &lp) * Self::total_assets(env.clone()) / total
    }

    pub fn advance(env: Env, till: Address) -> Option<Advance> {
        get_advance(&env, &till)
    }

    pub fn till_record(env: Env, till: Address) -> Option<TillRecord> {
        env.storage().persistent().get(&DataKey::Till(till))
    }
}

// -------------------------------------------------------------------- helpers

fn validate_config(env: &Env, c: &Config) {
    let full = BPS as u32;
    let ok = c.fee_bps <= 5_000
        && c.repay_bps > 0
        && c.repay_bps <= full
        && c.limit_bps <= full
        && c.window_periods > 0
        && c.window_periods <= 52
        && c.min_active_periods <= c.window_periods
        && c.max_advance > 0
        && c.first_advance > 0
        && c.first_advance <= c.max_advance
        && c.max_shop_bps <= full
        && c.max_lent_bps <= full
        && c.reserve_bps <= full
        && c.reserve_target_bps <= full
        && c.late_after_secs > 0
        && c.write_off_after_secs > c.late_after_secs;
    if !ok {
        panic_with_error!(env, VaultError::InvalidConfig);
    }
}

fn bump_instance(env: &Env) {
    env.storage()
        .instance()
        .extend_ttl(INSTANCE_THRESHOLD, INSTANCE_BUMP);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, PERSISTENT_THRESHOLD, PERSISTENT_BUMP);
}

fn admin(env: &Env) -> Address {
    env.storage().instance().get(&DataKey::Admin).unwrap()
}

fn config(env: &Env) -> Config {
    env.storage().instance().get(&DataKey::Config).unwrap()
}

fn token_client(env: &Env) -> token::Client<'_> {
    let token: Address = env.storage().instance().get(&DataKey::Token).unwrap();
    token::Client::new(env, &token)
}

/// Reads one of the vault's running totals.
fn get(env: &Env, key: &DataKey) -> i128 {
    env.storage().instance().get(key).unwrap_or(0)
}

fn add(env: &Env, key: &DataKey, change: i128) {
    env.storage().instance().set(key, &(get(env, key) + change));
}

fn shares_of(env: &Env, lp: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Shares(lp.clone()))
        .unwrap_or(0)
}

fn set_shares(env: &Env, lp: &Address, shares: i128) {
    let key = DataKey::Shares(lp.clone());
    env.storage().persistent().set(&key, &shares);
    bump_persistent(env, &key);
}

fn is_registered(env: &Env, till: &Address) -> bool {
    env.storage()
        .persistent()
        .has(&DataKey::Till(till.clone()))
}

fn till_record(env: &Env, till: &Address) -> TillRecord {
    env.storage()
        .persistent()
        .get(&DataKey::Till(till.clone()))
        .unwrap_or_else(|| panic_with_error!(env, VaultError::NotRegistered))
}

fn set_till_record(env: &Env, till: &Address, rec: &TillRecord) {
    let key = DataKey::Till(till.clone());
    env.storage().persistent().set(&key, rec);
    bump_persistent(env, &key);
}

fn get_advance(env: &Env, till: &Address) -> Option<Advance> {
    env.storage()
        .persistent()
        .get(&DataKey::Advance(till.clone()))
}

fn open_advance(env: &Env, till: &Address) -> Advance {
    get_advance(env, till).unwrap_or_else(|| panic_with_error!(env, VaultError::NoAdvance))
}

fn set_advance(env: &Env, till: &Address, adv: &Advance) {
    let key = DataKey::Advance(till.clone());
    env.storage().persistent().set(&key, adv);
    bump_persistent(env, &key);
}

fn left(adv: &Advance) -> i128 {
    adv.principal + adv.fee - adv.repaid
}

/// Principal portion of what has been repaid so far (pro-rata, rounded down).
fn principal_repaid(adv: &Advance) -> i128 {
    adv.repaid * adv.principal / (adv.principal + adv.fee)
}

/// Seconds since repayments last made real progress.
fn quiet_secs(env: &Env, adv: &Advance) -> u64 {
    env.ledger().timestamp().saturating_sub(adv.paid_at)
}

fn flag(env: &Env, till: &Address, adv: &mut Advance) {
    let unpaid = adv.principal - principal_repaid(adv);
    add(env, &DataKey::Receivable, -unpaid);
    add(env, &DataKey::AtRisk, unpaid);
    adv.standing = Standing::Late;
    Late {
        till: till.clone(),
        remaining: left(adv),
    }
    .publish(env);
}

/// Splits fee income between the reserve, up to its target, and lenders.
fn credit_fee(env: &Env, fee: i128) {
    let cfg = config(env);
    let assets = get(env, &DataKey::Cash) + get(env, &DataKey::Receivable);
    let room = assets * cfg.reserve_target_bps as i128 / BPS - get(env, &DataKey::Reserve);
    let saved = (fee * cfg.reserve_bps as i128 / BPS).min(room.max(0));
    add(env, &DataKey::Reserve, saved);
    add(env, &DataKey::Cash, fee - saved);
}

fn apply_repayment(env: &Env, till: &Address, amount: i128) {
    if amount <= 0 {
        panic_with_error!(env, VaultError::InvalidAmount);
    }
    bump_instance(env);
    let mut adv = open_advance(env, till);
    if amount > left(&adv) {
        panic_with_error!(env, VaultError::Overpayment);
    }
    let before = principal_repaid(&adv);
    adv.repaid += amount;
    let remaining = left(&adv);

    if adv.standing == Standing::WrittenOff {
        // Lenders are made whole first, then the reserve. The rest is the fee.
        let lenders = amount.min(adv.lender_loss);
        let reserve = (amount - lenders).min(adv.reserve_loss);
        adv.lender_loss -= lenders;
        adv.reserve_loss -= reserve;
        add(env, &DataKey::Cash, lenders);
        add(env, &DataKey::Reserve, reserve);
        credit_fee(env, amount - lenders - reserve);
    } else {
        // `remaining == 0` gives exactly the principal, so no rounding is left over.
        let principal = principal_repaid(&adv) - before;
        let owing = if adv.standing == Standing::Late {
            DataKey::AtRisk
        } else {
            DataKey::Receivable
        };
        add(env, &owing, -principal);
        add(env, &DataKey::Cash, principal);
        credit_fee(env, amount - principal);
    }

    if remaining == 0 {
        env.storage()
            .persistent()
            .remove(&DataKey::Advance(till.clone()));
        let mut rec = till_record(env, till);
        rec.completed += 1;
        let held = env.ledger().timestamp().saturating_sub(adv.started_at);
        if adv.standing == Standing::Open && held >= config(env).trust_after_secs {
            rec.best_repaid = rec.best_repaid.max(adv.principal);
        }
        set_till_record(env, till, &rec);
        RepaidInFull {
            till: till.clone(),
            principal: adv.principal,
            fee: adv.fee,
        }
        .publish(env);
    } else {
        let progress = (adv.principal + adv.fee) * MIN_PROGRESS_BPS / BPS;
        if adv.repaid - adv.paid_mark >= progress.max(1) {
            adv.paid_at = env.ledger().timestamp();
            adv.paid_mark = adv.repaid;
        }
        set_advance(env, till, &adv);
    }
    Repayment {
        till: till.clone(),
        amount,
        remaining,
    }
    .publish(env);
}
