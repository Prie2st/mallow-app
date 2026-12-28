//! The vault with lender protections (`contracts/vault`), used by the same
//! Till and Factory wasm that is live today.
mod common;

use common::vault::{Config, Standing, VaultError};
use common::*;
use soroban_sdk::{
    testutils::Address as _,
    token, Address, Env,
};

const DAY: u64 = 86_400;

fn config() -> Config {
    Config {
        fee_bps: 600,
        repay_bps: 1_000,
        limit_bps: 5_000,
        window_periods: 4,
        min_active_periods: 2,
        max_advance: 5_000 * USDC,
        first_advance: 50 * USDC,
        trust_after_secs: PERIOD,
        max_shop_bps: 500,
        max_lent_bps: 7_000,
        reserve_bps: 2_000,
        reserve_target_bps: 1_000,
        late_after_secs: DAY,
        write_off_after_secs: 7 * DAY,
    }
}

struct V<'a> {
    env: Env,
    admin: Address,
    token: token::Client<'a>,
    mint: token::StellarAssetClient<'a>,
    vault: vault::Client<'a>,
    factory: factory::Client<'a>,
}

struct Shop<'a> {
    till: till::Client<'a>,
    owner: Address,
}

fn setup_vault<'a>(cfg: Config) -> V<'a> {
    let env = new_env();
    let admin = Address::generate(&env);
    let sac = env.register_stellar_asset_contract_v2(admin.clone());
    let id = env.register(vault::WASM, (admin.clone(), sac.address(), cfg));
    let vault = vault::Client::new(&env, &id);
    let hash = env.deployer().upload_contract_wasm(till::WASM);
    let factory_id = env.register(
        factory::WASM,
        (
            admin.clone(),
            factory::FactoryConfig {
                till_wasm_hash: hash,
                token: sac.address(),
                capital: id,
                pool: None,
                period_secs: PERIOD,
            },
        ),
    );
    vault.set_factory(&factory_id);
    V {
        token: token::Client::new(&env, &sac.address()),
        mint: token::StellarAssetClient::new(&env, &sac.address()),
        factory: factory::Client::new(&env, &factory_id),
        vault,
        admin,
        env,
    }
}

impl<'a> V<'a> {
    fn now(&self) -> u64 {
        self.env.ledger().timestamp()
    }
    fn wait(&self, secs: u64) {
        set_time(&self.env, self.now() + secs);
    }
    fn funded(&self, amount: i128) -> Address {
        let a = Address::generate(&self.env);
        self.mint.mint(&a, &amount);
        a
    }
    fn lender(&self, amount: i128) -> Address {
        let lp = self.funded(amount);
        self.vault.deposit(&lp, &amount);
        lp
    }
    fn shop(&self) -> Shop<'a> {
        let owner = Address::generate(&self.env);
        let till = till::Client::new(&self.env, &self.factory.create_till(&owner));
        Shop { till, owner }
    }
    /// Sales in two periods. Order ids come from the clock, so they never repeat.
    fn sell(&self, s: &Shop, each: i128) {
        let buyer = self.funded(2 * each);
        s.till.pay(&buyer, &self.now(), &each);
        self.wait(PERIOD);
        s.till.pay(&buyer, &self.now(), &each);
    }
    /// An approved shop with 2,000 USDC of sales.
    fn ready_shop(&self) -> Shop<'a> {
        let s = self.shop();
        self.vault.review(&s.till.address, &true);
        self.sell(&s, 1_000 * USDC);
        s
    }
    fn repay_all(&self, s: &Shop) {
        let owed = self.vault.owed(&s.till.address);
        let from = self.funded(owed);
        self.vault.repay(&from, &s.till.address, &owed);
    }
    fn advance_state(&self, s: &Shop) -> Standing {
        self.vault.advance(&s.till.address).unwrap().standing
    }
    /// The vault's books must always match the tokens it holds.
    fn check_books(&self) {
        assert_eq!(
            self.token.balance(&self.vault.address),
            self.vault.cash() + self.vault.reserve()
        );
        for v in [self.vault.cash(), self.vault.receivable(), self.vault.at_risk(), self.vault.reserve()] {
            assert!(v >= 0);
        }
    }
}

// ------------------------------------------------------------------- approval

#[test]
fn faked_sales_unlock_nothing_without_approval() {
    let v = setup_vault(config());
    v.lender(10_000 * USDC);
    let s = v.shop();
    // The owner pays their own till, takes the money out and pays it in again.
    v.mint.mint(&s.owner, &(100 * USDC));
    for i in 0..40 {
        s.till.pay(&s.owner, &i, &(100 * USDC));
        s.till.withdraw(&s.owner, &(100 * USDC));
        if i == 20 {
            v.wait(PERIOD);
        }
    }
    let t = v.vault.terms(&s.till.address);
    assert_eq!(t.by_sales, 2_000 * USDC, "the sales look real");
    assert_eq!(t.limit, 0);
    assert_eq!(
        v.vault.try_request_advance(&s.till.address, &USDC).unwrap_err().unwrap(),
        VaultError::NotApproved.into()
    );
    v.check_books();
}

#[test]
fn approval_needs_the_admin_and_can_be_taken_back() {
    let v = setup_vault(config());
    v.lender(10_000 * USDC);
    let s = v.shop();
    v.vault.review(&s.till.address, &true);
    assert_eq!(v.env.auths()[0].0, v.admin);
    v.sell(&s, 1_000 * USDC);
    assert_eq!(v.vault.limit(&s.till.address), 50 * USDC);

    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.vault.review(&s.till.address, &false);
    // The open advance carries on, but there won't be another.
    assert_eq!(v.vault.owed(&s.till.address), 53 * USDC);
    v.repay_all(&s);
    assert_eq!(v.vault.limit(&s.till.address), 0);
}

#[test]
fn unknown_contracts_cannot_be_approved_or_borrow() {
    let v = setup_vault(config());
    v.lender(10_000 * USDC);
    let fake = Address::generate(&v.env);
    let not_registered: soroban_sdk::Error = VaultError::NotRegistered.into();
    assert_eq!(v.vault.try_review(&fake, &true).unwrap_err().unwrap(), not_registered);
    assert_eq!(v.vault.try_request_advance(&fake, &USDC).unwrap_err().unwrap(), not_registered);
    assert_eq!(v.vault.limit(&fake), 0);
    // A second factory could register contracts that aren't our Till.
    assert_eq!(
        v.vault.try_set_factory(&fake).unwrap_err().unwrap(),
        VaultError::FactoryAlreadySet.into()
    );
}

#[test]
fn nothing_works_without_the_right_signature() {
    let v = setup_vault(config());
    let lp = v.lender(10_000 * USDC);
    let s = v.ready_shop();
    let t = &s.till.address;
    v.env.set_auths(&[]);
    assert!(v.vault.try_review(t, &true).is_err());
    assert!(v.vault.try_set_config(&config()).is_err());
    assert!(v.vault.try_request_advance(t, &USDC).is_err());
    assert!(v.vault.try_withdraw(&lp, &USDC).is_err());
    assert!(v.vault.try_deposit(&lp, &USDC).is_err());
    assert!(v.vault.try_add_reserve(&lp, &USDC).is_err());
    assert!(v.vault.try_repay(&lp, t, &USDC).is_err());
    assert!(v.vault.try_record_repayment(t, &USDC).is_err());
    assert!(v.vault.try_register_till(&lp).is_err());
}

// ------------------------------------------------------------- growing limits

#[test]
fn limit_doubles_with_the_largest_advance_repaid_on_time() {
    let v = setup_vault(config());
    v.lender(100_000 * USDC);
    let s = v.ready_shop();
    for expected in [50, 100, 200, 400] {
        assert_eq!(v.vault.limit(&s.till.address), expected * USDC);
        v.vault.request_advance(&s.till.address, &(expected * USDC));
        v.wait(PERIOD);
        v.repay_all(&s);
        v.sell(&s, 1_000 * USDC);
    }
    let rec = v.vault.till_record(&s.till.address).unwrap();
    assert_eq!((rec.completed, rec.best_repaid), (4, 400 * USDC));
    v.check_books();
}

#[test]
fn quick_or_tiny_advances_do_not_raise_the_limit() {
    let v = setup_vault(config());
    v.lender(100_000 * USDC);
    let s = v.ready_shop();
    // Borrowed and repaid within a minute, again and again.
    for _ in 0..5 {
        v.vault.request_advance(&s.till.address, &(50 * USDC));
        v.wait(60);
        v.repay_all(&s);
    }
    assert_eq!(v.vault.limit(&s.till.address), 50 * USDC);
    // Held long enough, but only 1 USDC each.
    for _ in 0..2 {
        v.vault.request_advance(&s.till.address, &USDC);
        v.wait(PERIOD);
        v.repay_all(&s);
    }
    assert_eq!(v.vault.terms(&s.till.address).by_record, 50 * USDC);
}

// -------------------------------------------------------------- exposure caps

#[test]
fn one_shop_can_only_hold_its_share() {
    let v = setup_vault(Config { first_advance: 5_000 * USDC, ..config() });
    v.lender(1_000 * USDC);
    let s = v.ready_shop();
    assert_eq!(v.vault.limit(&s.till.address), 50 * USDC); // 5% of 1,000
    assert_eq!(
        v.vault.try_request_advance(&s.till.address, &(50 * USDC + 1)).unwrap_err().unwrap(),
        VaultError::OverLimit.into()
    );
}

#[test]
fn all_shops_together_can_only_hold_their_share() {
    let v = setup_vault(Config { first_advance: 5_000 * USDC, max_shop_bps: 4_000, ..config() });
    v.lender(1_000 * USDC);
    let shops = [v.shop(), v.shop(), v.shop()];
    for s in &shops {
        v.vault.review(&s.till.address, &true);
        let buyer = v.funded(1_000 * USDC);
        s.till.pay(&buyer, &1, &(1_000 * USDC));
    }
    v.wait(PERIOD);
    for s in &shops {
        let buyer = v.funded(1_000 * USDC);
        s.till.pay(&buyer, &2, &(1_000 * USDC));
    }
    // 40% each, 70% together.
    for (s, expected) in shops.iter().zip([400, 300, 0]) {
        assert_eq!(v.vault.limit(&s.till.address), expected * USDC);
        if expected > 0 {
            v.vault.request_advance(&s.till.address, &(expected * USDC));
        }
    }
    assert_eq!(v.vault.cash(), 300 * USDC);

    // Setting the cap to 0 stops new advances and nothing else.
    v.repay_all(&shops[0]);
    v.vault.set_config(&Config { max_lent_bps: 0, ..config() });
    assert_eq!(v.vault.limit(&shops[0].till.address), 0);
    v.repay_all(&shops[1]);
    v.check_books();
}

// ------------------------------------------------------------- safety reserve

#[test]
fn fees_fill_the_reserve_up_to_its_target() {
    let v = setup_vault(config());
    let lp = v.lender(1_000 * USDC);
    let s = v.ready_shop();
    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.repay_all(&s);
    // The fee is 3: a fifth goes to the reserve, the rest to lenders.
    assert_eq!(v.vault.reserve(), 6 * USDC / 10);
    assert_eq!(v.vault.value_of(&lp), 1_002 * USDC + 4 * USDC / 10);

    // Once the reserve holds 10% of the vault, lenders get whole fees.
    let friend = v.funded(200 * USDC);
    v.vault.add_reserve(&friend, &(200 * USDC));
    let value = v.vault.value_of(&lp);
    assert_eq!(value, 1_002 * USDC + 4 * USDC / 10, "not lenders' money yet");
    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.repay_all(&s);
    assert_eq!(v.vault.value_of(&lp), value + 3 * USDC);
    v.check_books();
}

#[test]
fn reserve_pays_for_losses_first() {
    let v = setup_vault(config());
    let lp = v.lender(1_000 * USDC);
    let friend = v.funded(30 * USDC);
    v.vault.add_reserve(&friend, &(30 * USDC));
    let s = v.ready_shop();
    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.wait(7 * DAY);
    v.vault.write_off(&s.till.address);
    assert_eq!(v.vault.reserve(), 0);
    assert_eq!(v.vault.value_of(&lp), 980 * USDC); // lost 20, not 50
    v.check_books();
}

// ----------------------------------------------------------------- late rules

#[test]
fn a_silent_shop_is_flagged_then_written_off_by_anyone() {
    let v = setup_vault(config());
    let lp = v.lender(1_000 * USDC);
    let s = v.ready_shop();
    let t = &s.till.address;
    v.vault.request_advance(t, &(50 * USDC));

    let not_late: soroban_sdk::Error = VaultError::NotLate.into();
    v.wait(DAY - 1);
    assert_eq!(v.vault.try_flag_late(t).unwrap_err().unwrap(), not_late);
    v.wait(1);
    v.env.set_auths(&[]); // nobody signs: anyone may call these
    v.vault.flag_late(t);
    assert_eq!(v.advance_state(&s), Standing::Late);
    assert_eq!((v.vault.receivable(), v.vault.at_risk()), (0, 50 * USDC));
    assert_eq!(v.vault.value_of(&lp), 950 * USDC);
    assert_eq!(v.vault.try_flag_late(t).unwrap_err().unwrap(), not_late);

    v.wait(6 * DAY - 1);
    assert_eq!(v.vault.try_write_off(t).unwrap_err().unwrap(), not_late);
    v.wait(1);
    v.vault.write_off(t);
    assert_eq!(v.advance_state(&s), Standing::WrittenOff);
    assert_eq!(v.vault.at_risk(), 0);
    assert_eq!(v.vault.try_write_off(t).unwrap_err().unwrap(), not_late);
    v.check_books();
}

#[test]
fn dust_repayments_do_not_stop_the_clock() {
    let v = setup_vault(config());
    v.lender(1_000 * USDC);
    let s = v.ready_shop();
    let t = &s.till.address;
    v.vault.request_advance(t, &(50 * USDC));
    let payer = v.funded(10 * USDC);
    for _ in 0..6 {
        v.wait(DAY / 6);
        v.vault.repay(&payer, t, &(USDC / 100));
    }
    v.vault.flag_late(t); // 0.06 repaid; 1% of the debt is 0.53
    // A real repayment restarts it.
    v.vault.repay(&payer, t, &USDC);
    v.wait(7 * DAY - 1);
    assert!(v.vault.try_write_off(t).is_err());
    v.check_books();
}

#[test]
fn leaving_early_does_not_dodge_a_flagged_loss() {
    let v = setup_vault(config());
    let (quick, slow) = (v.lender(500 * USDC), v.lender(500 * USDC));
    let s = v.ready_shop();
    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.wait(DAY);
    v.vault.flag_late(&s.till.address);
    assert_eq!(v.vault.withdraw(&quick, &(500 * USDC)), 475 * USDC);
    v.wait(6 * DAY);
    v.vault.write_off(&s.till.address);
    assert_eq!(v.vault.value_of(&slow), 475 * USDC, "both lost the same");
    v.check_books();
}

#[test]
fn joining_late_does_not_profit_from_a_recovery() {
    let v = setup_vault(Config { reserve_bps: 0, ..config() });
    let early = v.lender(1_000 * USDC);
    let s = v.ready_shop();
    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.wait(DAY);
    v.vault.flag_late(&s.till.address);
    let joined = v.lender(1_000 * USDC);
    assert_eq!(v.vault.shares(&joined), 1_000 * USDC, "pays the price without the flag");
    v.repay_all(&s);
    // Everyone's 1,000 is back, plus half of the 3 fee.
    assert_eq!(v.vault.value_of(&joined), 1_001 * USDC + USDC / 2);
    assert_eq!(v.vault.value_of(&early), v.vault.value_of(&joined));
    v.check_books();
}

#[test]
fn a_written_off_shop_keeps_repaying_from_its_sales() {
    let v = setup_vault(config());
    let lp = v.lender(1_000 * USDC);
    let friend = v.funded(20 * USDC);
    v.vault.add_reserve(&friend, &(20 * USDC));
    let s = v.ready_shop();
    let t = &s.till.address;
    v.vault.request_advance(t, &(50 * USDC));
    v.wait(7 * DAY);
    v.vault.write_off(t);
    assert_eq!(v.vault.value_of(&lp), 970 * USDC);
    let rec = v.vault.till_record(t).unwrap();
    assert!(rec.blocked && !rec.approved);
    assert_eq!(
        v.vault.try_review(t, &true).unwrap_err().unwrap(),
        VaultError::Blocked.into(),
        "not before it has repaid"
    );

    // It sells again: 10% still goes to the vault, lenders first.
    let buyer = v.funded(1_000 * USDC);
    assert_eq!(s.till.pay(&buyer, &1, &(300 * USDC)), 30 * USDC);
    assert_eq!((v.vault.value_of(&lp), v.vault.reserve()), (1_000 * USDC, 0));
    s.till.pay(&buyer, &2, &(200 * USDC));
    assert_eq!(v.vault.reserve(), 20 * USDC);
    s.till.pay(&buyer, &3, &(200 * USDC));
    assert_eq!(v.vault.owed(t), 0);
    v.check_books();

    // Approved again, it starts over with a small advance.
    v.vault.review(t, &true);
    v.sell(&s, 1_000 * USDC);
    assert_eq!(v.vault.limit(t), 50 * USDC);
}

#[test]
fn a_late_shop_that_catches_up_is_not_blocked_but_does_not_grow() {
    let v = setup_vault(config());
    let lp = v.lender(1_000 * USDC);
    let s = v.ready_shop();
    v.vault.request_advance(&s.till.address, &(50 * USDC));
    v.wait(2 * DAY);
    v.vault.flag_late(&s.till.address);
    v.repay_all(&s);
    assert_eq!(v.vault.at_risk(), 0);
    assert_eq!(v.vault.value_of(&lp), 1_002 * USDC + 4 * USDC / 10);
    v.sell(&s, 1_000 * USDC);
    assert_eq!(v.vault.limit(&s.till.address), 50 * USDC);
    v.check_books();
}

// ----------------------------------------------------------------- accounting

#[test]
fn tokens_sent_straight_to_the_vault_do_not_move_the_price() {
    let v = setup_vault(config());
    let attacker = v.funded(1_001 * USDC);
    v.vault.deposit(&attacker, &1);
    v.token.transfer(&attacker, &v.vault.address, &(1_000 * USDC));
    let lp = v.lender(500 * USDC);
    assert_eq!(v.vault.value_of(&lp), 500 * USDC);
    assert_eq!(v.vault.value_of(&attacker), 1);
}

#[test]
fn books_balance_through_awkward_amounts() {
    let v = setup_vault(Config { max_shop_bps: 5_000, first_advance: 777 * USDC, ..config() });
    let lp = v.lender(1_000 * USDC + 7);
    let s = v.ready_shop();
    let t = &s.till.address;
    let (odd, buyer) = (3_333_333_i128, v.funded(100_000 * USDC));
    for (round, flagged) in [false, true, false].into_iter().enumerate() {
        v.vault.request_advance(t, &(17 * odd + round as i128));
        if flagged {
            v.wait(DAY);
            v.vault.flag_late(t);
        }
        let mut order = v.now() * 1_000;
        while v.vault.owed(t) > 0 {
            s.till.pay(&buyer, &order, &(7 * odd + 1));
            order += 1;
            v.check_books();
        }
        assert_eq!((v.vault.receivable(), v.vault.at_risk()), (0, 0));
        v.wait(PERIOD);
        s.till.pay(&buyer, &order, &(100 * USDC));
    }
    // The last lender out takes everything that isn't reserve.
    v.vault.withdraw(&lp, &v.vault.shares(&lp));
    assert_eq!((v.vault.cash(), v.vault.total_shares()), (0, 0));
    v.check_books();
}

#[test]
fn bad_settings_are_refused() {
    let v = setup_vault(config());
    for bad in [
        Config { first_advance: 0, ..config() },
        Config { first_advance: 5_001 * USDC, ..config() },
        Config { max_shop_bps: 10_001, ..config() },
        Config { max_lent_bps: 10_001, ..config() },
        Config { reserve_bps: 10_001, ..config() },
        Config { late_after_secs: 0, ..config() },
        Config { write_off_after_secs: DAY, ..config() },
    ] {
        assert_eq!(
            v.vault.try_set_config(&bad).unwrap_err().unwrap(),
            VaultError::InvalidConfig.into()
        );
    }
}
