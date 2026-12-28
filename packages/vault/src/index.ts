import { Buffer } from "buffer";
import { Address } from "@stellar/stellar-sdk";
import {
  AssembledTransaction,
  Client as ContractClient,
  ClientOptions as ContractClientOptions,
  MethodOptions,
  Result,
  Spec as ContractSpec,
} from "@stellar/stellar-sdk/contract";
import type {
  u32,
  i32,
  u64,
  i64,
  u128,
  i128,
  u256,
  i256,
  Option,
  Timepoint,
  Duration,
} from "@stellar/stellar-sdk/contract";
export * from "@stellar/stellar-sdk";
export * as contract from "@stellar/stellar-sdk/contract";
export * as rpc from "@stellar/stellar-sdk/rpc";

if (typeof window !== "undefined") {
  //@ts-ignore Buffer exists
  window.Buffer = window.Buffer || Buffer;
}






/**
 * Every cap on a till's next advance. The lowest one is its limit.
 */
export interface Terms {
  /**
 * What its repayment record allows.
 */
by_record: i128;
  /**
 * Share of recent sales (0 without enough active periods).
 */
by_sales: i128;
  /**
 * What one shop may hold, and what is left to lend overall.
 */
by_vault: i128;
  limit: i128;
}


export interface Config {
  /**
 * Flat fee charged on an advance, in bps of the principal.
 */
fee_bps: u32;
  /**
 * Cap on a shop's first advance.
 */
first_advance: i128;
  /**
 * Without a real repayment for this long, an advance is late.
 */
late_after_secs: u64;
  /**
 * Advance limit as a share of sales over `window_periods`, in bps.
 */
limit_bps: u32;
  /**
 * Absolute cap on a single advance.
 */
max_advance: i128;
  /**
 * Most of the vault that can be lent out at once, in bps. 0 stops new advances.
 */
max_lent_bps: u32;
  /**
 * Most of the vault that one shop can hold, in bps.
 */
max_shop_bps: u32;
  /**
 * Minimum number of periods with sales inside the window to qualify.
 */
min_active_periods: u32;
  /**
 * Share of each incoming till payment that goes to repayment, in bps.
 */
repay_bps: u32;
  /**
 * Share of each fee that goes to the safety reserve, in bps.
 */
reserve_bps: u32;
  /**
 * Fees stop filling the reserve once it reaches this share of the vault, in bps.
 */
reserve_target_bps: u32;
  /**
 * An advance must stay open this long before repaying it raises the limit.
 */
trust_after_secs: u64;
  /**
 * Number of sales periods (including the current one) used for underwriting.
 */
window_periods: u32;
  /**
 * Without a real repayment for this long, anyone can write it off.
 */
write_off_after_secs: u64;
}


/**
 * An advance that hasn't been repaid in full.
 */
export interface Advance {
  fee: i128;
  /**
 * Written-off principal that lenders haven't got back yet.
 */
lender_loss: i128;
  /**
 * Last time repayments added up to real progress.
 */
paid_at: u64;
  /**
 * `repaid` at `paid_at`.
 */
paid_mark: i128;
  principal: i128;
  repaid: i128;
  /**
 * Written-off principal that the reserve paid and hasn't got back yet.
 */
reserve_loss: i128;
  standing: Standing;
  started_at: u64;
}

export enum Standing {
  Open = 0,
  Late = 1,
  WrittenOff = 2,
}






/**
 * Per-till record kept by the vault.
 */
export interface TillRecord {
  /**
 * The admin has checked this shop.
 */
approved: boolean;
  /**
 * Largest advance repaid on time.
 */
best_repaid: i128;
  /**
 * Set when an advance was written off; blocks new advances.
 */
blocked: boolean;
  /**
 * Advances repaid in full.
 */
completed: u32;
}

export const VaultError = {
  1: {message:"InvalidAmount"},
  2: {message:"InvalidConfig"},
  3: {message:"NotRegistered"},
  4: {message:"AlreadyRegistered"},
  5: {message:"AdvanceOpen"},
  6: {message:"NoAdvance"},
  7: {message:"OverLimit"},
  8: {message:"InsufficientLiquidity"},
  9: {message:"InsufficientShares"},
  10: {message:"Blocked"},
  11: {message:"Overpayment"},
  12: {message:"FactoryNotSet"},
  13: {message:"NotApproved"},
  14: {message:"NotLate"},
  15: {message:"FactoryAlreadySet"},
  /**
   * Every lender's money is lost. New deposits would only pay for it.
   */
  16: {message:"VaultEmpty"}
}





export interface Client {
  /**
   * Construct and simulate a cash transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Lenders' cash. The reserve is not part of it.
   */
  cash: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a owed transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Remaining amount `till` owes (principal + fee - repaid), 0 if none.
   */
  owed: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a admin transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  admin: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a limit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * How much `till` can draw right now (0 if not eligible).
   */
  limit: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a repay transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Anyone (usually the merchant) can pay down an advance directly.
   */
  repay: ({from, till, amount}: {from: string, till: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a terms transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The caps on `till`'s next advance, whether or not it is approved or
   * already has one open. `limit` is what it can draw right now.
   */
  terms: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<Terms>>

  /**
   * Construct and simulate a token transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  token: (options?: MethodOptions) => Promise<AssembledTransaction<string>>

  /**
   * Construct and simulate a config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  config: (options?: MethodOptions) => Promise<AssembledTransaction<Config>>

  /**
   * Construct and simulate a review transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Lets a shop borrow, or stops it from borrowing again. Its open advance
   * carries on either way. A shop that was written off can be approved again
   * only after it has repaid everything.
   */
  review: ({till, approved}: {till: string, approved: boolean}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  shares: ({lp}: {lp: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a advance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  advance: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<Advance>>>

  /**
   * Construct and simulate a at_risk transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Outstanding principal of flagged advances.
   */
  at_risk: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a deposit transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * LP deposits `amount` of the vault token and receives shares.
   */
  deposit: ({lp, amount}: {lp: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a factory transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  factory: (options?: MethodOptions) => Promise<AssembledTransaction<Option<string>>>

  /**
   * Construct and simulate a reserve transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Money set aside to pay for losses.
   */
  reserve: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a value_of transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * What `lp` would get for its shares at the current share price.
   */
  value_of: ({lp}: {lp: string}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a withdraw transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * LP burns `shares` and receives their value in tokens (cash only).
   */
  withdraw: ({lp, shares}: {lp: string, shares: i128}, options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a flag_late transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Flags an advance that has gone `late_after_secs` without a real
   * repayment. Anyone can call it. Its unpaid principal leaves
   * `total_assets` at once and comes back as the shop repays.
   */
  flag_late: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a repay_bps transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  repay_bps: (options?: MethodOptions) => Promise<AssembledTransaction<u32>>

  /**
   * Construct and simulate a write_off transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Writes off an advance after `write_off_after_secs` without a real
   * repayment. Anyone can call it. The reserve pays first and lenders bear
   * the rest. The shop is blocked but still owes the money, and its till
   * keeps repaying from every sale.
   */
  write_off: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a receivable transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Outstanding principal of advances that are being repaid.
   */
  receivable: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a set_config transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  set_config: ({config}: {config: Config}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a add_reserve transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Adds money to the safety reserve for good. It is a gift to lenders.
   */
  add_reserve: ({from, amount}: {from: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a set_factory transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Links the Factory that deploys tills. Only once: a second factory could
   * register contracts that aren't our Till.
   */
  set_factory: ({factory}: {factory: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a till_record transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  till_record: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<Option<TillRecord>>>

  /**
   * Construct and simulate a total_assets transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Lenders' money: cash plus advances that are being repaid.
   */
  total_assets: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a total_shares transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   */
  total_shares: (options?: MethodOptions) => Promise<AssembledTransaction<i128>>

  /**
   * Construct and simulate a register_till transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Called by the Factory for every till it deploys.
   */
  register_till: ({till}: {till: string}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

  /**
   * Construct and simulate a request_advance transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * The merchant who owns `till` draws an advance of `amount`. Paid to the
   * merchant's own address (not to the till, so it isn't counted as a sale).
   */
  request_advance: ({till, amount}: {till: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<Advance>>

  /**
   * Construct and simulate a record_repayment transaction. Returns an `AssembledTransaction` object which will have a `result` field containing the result of the simulation. If this transaction changes contract state, you will need to call `signAndSend()` on the returned object.
   * Called by a registered till right after it transferred `amount` here.
   */
  record_repayment: ({till, amount}: {till: string, amount: i128}, options?: MethodOptions) => Promise<AssembledTransaction<null>>

}
export class Client extends ContractClient {
  static async deploy<T = Client>(
        /** Constructor/Initialization Args for the contract's `__constructor` method */
        {admin, token, config}: {admin: string, token: string, config: Config},
    /** Options for initializing a Client as well as for calling a method, with extras specific to deploying. */
    options: MethodOptions &
      Omit<ContractClientOptions, "contractId"> & {
        /** The hash of the Wasm blob, which must already be installed on-chain. */
        wasmHash: Buffer | string;
        /** Salt used to generate the contract's ID. Passed through to {@link Operation.createCustomContract}. Default: random. */
        salt?: Buffer | Uint8Array;
        /** The format used to decode `wasmHash`, if it's provided as a string. */
        format?: "hex" | "base64";
      }
  ): Promise<AssembledTransaction<T>> {
    return ContractClient.deploy({admin, token, config}, options)
  }
  constructor(public readonly options: ContractClientOptions) {
    super(
      new ContractSpec([ "AAAABQAAAAAAAAAAAAAABExhdGUAAAABAAAABGxhdGUAAAACAAAAAAAAAAR0aWxsAAAAEwAAAAEAAAAAAAAACXJlbWFpbmluZwAAAAAAAAsAAAAAAAAAAg==",
        "AAAAAQAAAEBFdmVyeSBjYXAgb24gYSB0aWxsJ3MgbmV4dCBhZHZhbmNlLiBUaGUgbG93ZXN0IG9uZSBpcyBpdHMgbGltaXQuAAAAAAAAAAVUZXJtcwAAAAAAAAQAAAAhV2hhdCBpdHMgcmVwYXltZW50IHJlY29yZCBhbGxvd3MuAAAAAAAACWJ5X3JlY29yZAAAAAAAAAsAAAA4U2hhcmUgb2YgcmVjZW50IHNhbGVzICgwIHdpdGhvdXQgZW5vdWdoIGFjdGl2ZSBwZXJpb2RzKS4AAAAIYnlfc2FsZXMAAAALAAAAOVdoYXQgb25lIHNob3AgbWF5IGhvbGQsIGFuZCB3aGF0IGlzIGxlZnQgdG8gbGVuZCBvdmVyYWxsLgAAAAAAAAhieV92YXVsdAAAAAsAAAAAAAAABWxpbWl0AAAAAAAACw==",
        "AAAAAQAAAAAAAAAAAAAABkNvbmZpZwAAAAAADgAAADhGbGF0IGZlZSBjaGFyZ2VkIG9uIGFuIGFkdmFuY2UsIGluIGJwcyBvZiB0aGUgcHJpbmNpcGFsLgAAAAdmZWVfYnBzAAAAAAQAAAAeQ2FwIG9uIGEgc2hvcCdzIGZpcnN0IGFkdmFuY2UuAAAAAAANZmlyc3RfYWR2YW5jZQAAAAAAAAsAAAA7V2l0aG91dCBhIHJlYWwgcmVwYXltZW50IGZvciB0aGlzIGxvbmcsIGFuIGFkdmFuY2UgaXMgbGF0ZS4AAAAAD2xhdGVfYWZ0ZXJfc2VjcwAAAAAGAAAAQEFkdmFuY2UgbGltaXQgYXMgYSBzaGFyZSBvZiBzYWxlcyBvdmVyIGB3aW5kb3dfcGVyaW9kc2AsIGluIGJwcy4AAAAJbGltaXRfYnBzAAAAAAAABAAAACFBYnNvbHV0ZSBjYXAgb24gYSBzaW5nbGUgYWR2YW5jZS4AAAAAAAALbWF4X2FkdmFuY2UAAAAACwAAAE1Nb3N0IG9mIHRoZSB2YXVsdCB0aGF0IGNhbiBiZSBsZW50IG91dCBhdCBvbmNlLCBpbiBicHMuIDAgc3RvcHMgbmV3IGFkdmFuY2VzLgAAAAAAAAxtYXhfbGVudF9icHMAAAAEAAAAMU1vc3Qgb2YgdGhlIHZhdWx0IHRoYXQgb25lIHNob3AgY2FuIGhvbGQsIGluIGJwcy4AAAAAAAAMbWF4X3Nob3BfYnBzAAAABAAAAEJNaW5pbXVtIG51bWJlciBvZiBwZXJpb2RzIHdpdGggc2FsZXMgaW5zaWRlIHRoZSB3aW5kb3cgdG8gcXVhbGlmeS4AAAAAABJtaW5fYWN0aXZlX3BlcmlvZHMAAAAAAAQAAABDU2hhcmUgb2YgZWFjaCBpbmNvbWluZyB0aWxsIHBheW1lbnQgdGhhdCBnb2VzIHRvIHJlcGF5bWVudCwgaW4gYnBzLgAAAAAJcmVwYXlfYnBzAAAAAAAABAAAADpTaGFyZSBvZiBlYWNoIGZlZSB0aGF0IGdvZXMgdG8gdGhlIHNhZmV0eSByZXNlcnZlLCBpbiBicHMuAAAAAAALcmVzZXJ2ZV9icHMAAAAABAAAAE5GZWVzIHN0b3AgZmlsbGluZyB0aGUgcmVzZXJ2ZSBvbmNlIGl0IHJlYWNoZXMgdGhpcyBzaGFyZSBvZiB0aGUgdmF1bHQsIGluIGJwcy4AAAAAABJyZXNlcnZlX3RhcmdldF9icHMAAAAAAAQAAABIQW4gYWR2YW5jZSBtdXN0IHN0YXkgb3BlbiB0aGlzIGxvbmcgYmVmb3JlIHJlcGF5aW5nIGl0IHJhaXNlcyB0aGUgbGltaXQuAAAAEHRydXN0X2FmdGVyX3NlY3MAAAAGAAAASk51bWJlciBvZiBzYWxlcyBwZXJpb2RzIChpbmNsdWRpbmcgdGhlIGN1cnJlbnQgb25lKSB1c2VkIGZvciB1bmRlcndyaXRpbmcuAAAAAAAOd2luZG93X3BlcmlvZHMAAAAAAAQAAABAV2l0aG91dCBhIHJlYWwgcmVwYXltZW50IGZvciB0aGlzIGxvbmcsIGFueW9uZSBjYW4gd3JpdGUgaXQgb2ZmLgAAABR3cml0ZV9vZmZfYWZ0ZXJfc2VjcwAAAAY=",
        "AAAAAQAAACtBbiBhZHZhbmNlIHRoYXQgaGFzbid0IGJlZW4gcmVwYWlkIGluIGZ1bGwuAAAAAAAAAAAHQWR2YW5jZQAAAAAJAAAAAAAAAANmZWUAAAAACwAAADhXcml0dGVuLW9mZiBwcmluY2lwYWwgdGhhdCBsZW5kZXJzIGhhdmVuJ3QgZ290IGJhY2sgeWV0LgAAAAtsZW5kZXJfbG9zcwAAAAALAAAAL0xhc3QgdGltZSByZXBheW1lbnRzIGFkZGVkIHVwIHRvIHJlYWwgcHJvZ3Jlc3MuAAAAAAdwYWlkX2F0AAAAAAYAAAAWYHJlcGFpZGAgYXQgYHBhaWRfYXRgLgAAAAAACXBhaWRfbWFyawAAAAAAAAsAAAAAAAAACXByaW5jaXBhbAAAAAAAAAsAAAAAAAAABnJlcGFpZAAAAAAACwAAAERXcml0dGVuLW9mZiBwcmluY2lwYWwgdGhhdCB0aGUgcmVzZXJ2ZSBwYWlkIGFuZCBoYXNuJ3QgZ290IGJhY2sgeWV0LgAAAAxyZXNlcnZlX2xvc3MAAAALAAAAAAAAAAhzdGFuZGluZwAAB9AAAAAIU3RhbmRpbmcAAAAAAAAACnN0YXJ0ZWRfYXQAAAAAAAY=",
        "AAAAAwAAAAAAAAAAAAAACFN0YW5kaW5nAAAAAwAAAAAAAAAET3BlbgAAAAAAAAAAAAAABExhdGUAAAABAAAAAAAAAApXcml0dGVuT2ZmAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAACFJldmlld2VkAAAAAQAAAAhyZXZpZXdlZAAAAAIAAAAAAAAABHRpbGwAAAATAAAAAQAAAAAAAAAIYXBwcm92ZWQAAAABAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAACFdpdGhkcmV3AAAAAQAAAAh3aXRoZHJhdwAAAAMAAAAAAAAAAmxwAAAAAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAAAAAAGc2hhcmVzAAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAACURlcG9zaXRlZAAAAAAAAAEAAAAHZGVwb3NpdAAAAAADAAAAAAAAAAJscAAAAAAAEwAAAAEAAAAAAAAABmFtb3VudAAAAAAACwAAAAAAAAAAAAAABnNoYXJlcwAAAAAACwAAAAAAAAAC",
        "AAAABQAAAAAAAAAAAAAACVJlcGF5bWVudAAAAAAAAAEAAAAJcmVwYXltZW50AAAAAAAAAwAAAAAAAAAEdGlsbAAAABMAAAABAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAAAAAAAAAAAAlyZW1haW5pbmcAAAAAAAALAAAAAAAAAAI=",
        "AAAAAQAAACJQZXItdGlsbCByZWNvcmQga2VwdCBieSB0aGUgdmF1bHQuAAAAAAAAAAAAClRpbGxSZWNvcmQAAAAAAAQAAAAgVGhlIGFkbWluIGhhcyBjaGVja2VkIHRoaXMgc2hvcC4AAAAIYXBwcm92ZWQAAAABAAAAH0xhcmdlc3QgYWR2YW5jZSByZXBhaWQgb24gdGltZS4AAAAAC2Jlc3RfcmVwYWlkAAAAAAsAAAA5U2V0IHdoZW4gYW4gYWR2YW5jZSB3YXMgd3JpdHRlbiBvZmY7IGJsb2NrcyBuZXcgYWR2YW5jZXMuAAAAAAAAB2Jsb2NrZWQAAAAAAQAAABhBZHZhbmNlcyByZXBhaWQgaW4gZnVsbC4AAAAJY29tcGxldGVkAAAAAAAABA==",
        "AAAABAAAAAAAAAAAAAAAClZhdWx0RXJyb3IAAAAAABAAAAAAAAAADUludmFsaWRBbW91bnQAAAAAAAABAAAAAAAAAA1JbnZhbGlkQ29uZmlnAAAAAAAAAgAAAAAAAAANTm90UmVnaXN0ZXJlZAAAAAAAAAMAAAAAAAAAEUFscmVhZHlSZWdpc3RlcmVkAAAAAAAABAAAAAAAAAALQWR2YW5jZU9wZW4AAAAABQAAAAAAAAAJTm9BZHZhbmNlAAAAAAAABgAAAAAAAAAJT3ZlckxpbWl0AAAAAAAABwAAAAAAAAAVSW5zdWZmaWNpZW50TGlxdWlkaXR5AAAAAAAACAAAAAAAAAASSW5zdWZmaWNpZW50U2hhcmVzAAAAAAAJAAAAAAAAAAdCbG9ja2VkAAAAAAoAAAAAAAAAC092ZXJwYXltZW50AAAAAAsAAAAAAAAADUZhY3RvcnlOb3RTZXQAAAAAAAAMAAAAAAAAAAtOb3RBcHByb3ZlZAAAAAANAAAAAAAAAAdOb3RMYXRlAAAAAA4AAAAAAAAAEUZhY3RvcnlBbHJlYWR5U2V0AAAAAAAADwAAAEFFdmVyeSBsZW5kZXIncyBtb25leSBpcyBsb3N0LiBOZXcgZGVwb3NpdHMgd291bGQgb25seSBwYXkgZm9yIGl0LgAAAAAAAApWYXVsdEVtcHR5AAAAAAAQ",
        "AAAABQAAAAAAAAAAAAAACldyaXR0ZW5PZmYAAAAAAAEAAAALd3JpdHRlbl9vZmYAAAAABAAAAAAAAAAEdGlsbAAAABMAAAABAAAAI1VucGFpZCBwcmluY2lwYWwgdGhhdCBsZW5kZXJzIGxvc2UuAAAAAA5wcmluY2lwYWxfbG9zdAAAAAAACwAAAAAAAAArVW5wYWlkIHByaW5jaXBhbCB0aGF0IHRoZSByZXNlcnZlIHBhaWQgZm9yLgAAAAAHY292ZXJlZAAAAAALAAAAAAAAACdXaGF0IHRoZSBzaG9wIHN0aWxsIG93ZXMsIGZlZSBpbmNsdWRlZC4AAAAACXJlbWFpbmluZwAAAAAAAAsAAAAAAAAAAg==",
        "AAAABQAAAAAAAAAAAAAADFJlcGFpZEluRnVsbAAAAAEAAAAOcmVwYWlkX2luX2Z1bGwAAAAAAAMAAAAAAAAABHRpbGwAAAATAAAAAQAAAAAAAAAJcHJpbmNpcGFsAAAAAAAACwAAAAAAAAAAAAAAA2ZlZQAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAADFJlc2VydmVBZGRlZAAAAAEAAAANcmVzZXJ2ZV9hZGRlZAAAAAAAAAIAAAAAAAAABGZyb20AAAATAAAAAQAAAAAAAAAGYW1vdW50AAAAAAALAAAAAAAAAAI=",
        "AAAABQAAAAAAAAAAAAAADUFkdmFuY2VJc3N1ZWQAAAAAAAABAAAAB2FkdmFuY2UAAAAABAAAAAAAAAAEdGlsbAAAABMAAAABAAAAAAAAAAhtZXJjaGFudAAAABMAAAAAAAAAAAAAAAlwcmluY2lwYWwAAAAAAAALAAAAAAAAAAAAAAADZmVlAAAAAAsAAAAAAAAAAg==",
        "AAAAAAAAAC1MZW5kZXJzJyBjYXNoLiBUaGUgcmVzZXJ2ZSBpcyBub3QgcGFydCBvZiBpdC4AAAAAAAAEY2FzaAAAAAAAAAABAAAACw==",
        "AAAAAAAAAENSZW1haW5pbmcgYW1vdW50IGB0aWxsYCBvd2VzIChwcmluY2lwYWwgKyBmZWUgLSByZXBhaWQpLCAwIGlmIG5vbmUuAAAAAARvd2VkAAAAAQAAAAAAAAAEdGlsbAAAABMAAAABAAAACw==",
        "AAAAAAAAAAAAAAAFYWRtaW4AAAAAAAAAAAAAAQAAABM=",
        "AAAAAAAAADdIb3cgbXVjaCBgdGlsbGAgY2FuIGRyYXcgcmlnaHQgbm93ICgwIGlmIG5vdCBlbGlnaWJsZSkuAAAAAAVsaW1pdAAAAAAAAAEAAAAAAAAABHRpbGwAAAATAAAAAQAAAAs=",
        "AAAAAAAAAD9BbnlvbmUgKHVzdWFsbHkgdGhlIG1lcmNoYW50KSBjYW4gcGF5IGRvd24gYW4gYWR2YW5jZSBkaXJlY3RseS4AAAAABXJlcGF5AAAAAAAAAwAAAAAAAAAEZnJvbQAAABMAAAAAAAAABHRpbGwAAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAA",
        "AAAAAAAAAIBUaGUgY2FwcyBvbiBgdGlsbGAncyBuZXh0IGFkdmFuY2UsIHdoZXRoZXIgb3Igbm90IGl0IGlzIGFwcHJvdmVkIG9yCmFscmVhZHkgaGFzIG9uZSBvcGVuLiBgbGltaXRgIGlzIHdoYXQgaXQgY2FuIGRyYXcgcmlnaHQgbm93LgAAAAV0ZXJtcwAAAAAAAAEAAAAAAAAABHRpbGwAAAATAAAAAQAAB9AAAAAFVGVybXMAAAA=",
        "AAAAAAAAAAAAAAAFdG9rZW4AAAAAAAAAAAAAAQAAABM=",
        "AAAAAAAAAAAAAAAGY29uZmlnAAAAAAAAAAAAAQAAB9AAAAAGQ29uZmlnAAA=",
        "AAAAAAAAALRMZXRzIGEgc2hvcCBib3Jyb3csIG9yIHN0b3BzIGl0IGZyb20gYm9ycm93aW5nIGFnYWluLiBJdHMgb3BlbiBhZHZhbmNlCmNhcnJpZXMgb24gZWl0aGVyIHdheS4gQSBzaG9wIHRoYXQgd2FzIHdyaXR0ZW4gb2ZmIGNhbiBiZSBhcHByb3ZlZCBhZ2Fpbgpvbmx5IGFmdGVyIGl0IGhhcyByZXBhaWQgZXZlcnl0aGluZy4AAAAGcmV2aWV3AAAAAAACAAAAAAAAAAR0aWxsAAAAEwAAAAAAAAAIYXBwcm92ZWQAAAABAAAAAA==",
        "AAAAAAAAAAAAAAAGc2hhcmVzAAAAAAABAAAAAAAAAAJscAAAAAAAEwAAAAEAAAAL",
        "AAAAAAAAAAAAAAAHYWR2YW5jZQAAAAABAAAAAAAAAAR0aWxsAAAAEwAAAAEAAAPoAAAH0AAAAAdBZHZhbmNlAA==",
        "AAAAAAAAACpPdXRzdGFuZGluZyBwcmluY2lwYWwgb2YgZmxhZ2dlZCBhZHZhbmNlcy4AAAAAAAdhdF9yaXNrAAAAAAAAAAABAAAACw==",
        "AAAAAAAAADxMUCBkZXBvc2l0cyBgYW1vdW50YCBvZiB0aGUgdmF1bHQgdG9rZW4gYW5kIHJlY2VpdmVzIHNoYXJlcy4AAAAHZGVwb3NpdAAAAAACAAAAAAAAAAJscAAAAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAQAAAAs=",
        "AAAAAAAAAAAAAAAHZmFjdG9yeQAAAAAAAAAAAQAAA+gAAAAT",
        "AAAAAAAAACJNb25leSBzZXQgYXNpZGUgdG8gcGF5IGZvciBsb3NzZXMuAAAAAAAHcmVzZXJ2ZQAAAAAAAAAAAQAAAAs=",
        "AAAAAAAAAD5XaGF0IGBscGAgd291bGQgZ2V0IGZvciBpdHMgc2hhcmVzIGF0IHRoZSBjdXJyZW50IHNoYXJlIHByaWNlLgAAAAAACHZhbHVlX29mAAAAAQAAAAAAAAACbHAAAAAAABMAAAABAAAACw==",
        "AAAAAAAAAEFMUCBidXJucyBgc2hhcmVzYCBhbmQgcmVjZWl2ZXMgdGhlaXIgdmFsdWUgaW4gdG9rZW5zIChjYXNoIG9ubHkpLgAAAAAAAAh3aXRoZHJhdwAAAAIAAAAAAAAAAmxwAAAAAAATAAAAAAAAAAZzaGFyZXMAAAAAAAsAAAABAAAACw==",
        "AAAAAAAAALRGbGFncyBhbiBhZHZhbmNlIHRoYXQgaGFzIGdvbmUgYGxhdGVfYWZ0ZXJfc2Vjc2Agd2l0aG91dCBhIHJlYWwKcmVwYXltZW50LiBBbnlvbmUgY2FuIGNhbGwgaXQuIEl0cyB1bnBhaWQgcHJpbmNpcGFsIGxlYXZlcwpgdG90YWxfYXNzZXRzYCBhdCBvbmNlIGFuZCBjb21lcyBiYWNrIGFzIHRoZSBzaG9wIHJlcGF5cy4AAAAJZmxhZ19sYXRlAAAAAAAAAQAAAAAAAAAEdGlsbAAAABMAAAAA",
        "AAAAAAAAAAAAAAAJcmVwYXlfYnBzAAAAAAAAAAAAAAEAAAAE",
        "AAAAAAAAAO1Xcml0ZXMgb2ZmIGFuIGFkdmFuY2UgYWZ0ZXIgYHdyaXRlX29mZl9hZnRlcl9zZWNzYCB3aXRob3V0IGEgcmVhbApyZXBheW1lbnQuIEFueW9uZSBjYW4gY2FsbCBpdC4gVGhlIHJlc2VydmUgcGF5cyBmaXJzdCBhbmQgbGVuZGVycyBiZWFyCnRoZSByZXN0LiBUaGUgc2hvcCBpcyBibG9ja2VkIGJ1dCBzdGlsbCBvd2VzIHRoZSBtb25leSwgYW5kIGl0cyB0aWxsCmtlZXBzIHJlcGF5aW5nIGZyb20gZXZlcnkgc2FsZS4AAAAAAAAJd3JpdGVfb2ZmAAAAAAAAAQAAAAAAAAAEdGlsbAAAABMAAAAA",
        "AAAAAAAAADhPdXRzdGFuZGluZyBwcmluY2lwYWwgb2YgYWR2YW5jZXMgdGhhdCBhcmUgYmVpbmcgcmVwYWlkLgAAAApyZWNlaXZhYmxlAAAAAAAAAAAAAQAAAAs=",
        "AAAAAAAAAAAAAAAKc2V0X2NvbmZpZwAAAAAAAQAAAAAAAAAGY29uZmlnAAAAAAfQAAAABkNvbmZpZwAAAAAAAA==",
        "AAAAAAAAAENBZGRzIG1vbmV5IHRvIHRoZSBzYWZldHkgcmVzZXJ2ZSBmb3IgZ29vZC4gSXQgaXMgYSBnaWZ0IHRvIGxlbmRlcnMuAAAAAAthZGRfcmVzZXJ2ZQAAAAACAAAAAAAAAARmcm9tAAAAEwAAAAAAAAAGYW1vdW50AAAAAAALAAAAAA==",
        "AAAAAAAAAHBMaW5rcyB0aGUgRmFjdG9yeSB0aGF0IGRlcGxveXMgdGlsbHMuIE9ubHkgb25jZTogYSBzZWNvbmQgZmFjdG9yeSBjb3VsZApyZWdpc3RlciBjb250cmFjdHMgdGhhdCBhcmVuJ3Qgb3VyIFRpbGwuAAAAC3NldF9mYWN0b3J5AAAAAAEAAAAAAAAAB2ZhY3RvcnkAAAAAEwAAAAA=",
        "AAAAAAAAAAAAAAALdGlsbF9yZWNvcmQAAAAAAQAAAAAAAAAEdGlsbAAAABMAAAABAAAD6AAAB9AAAAAKVGlsbFJlY29yZAAA",
        "AAAAAAAAADlMZW5kZXJzJyBtb25leTogY2FzaCBwbHVzIGFkdmFuY2VzIHRoYXQgYXJlIGJlaW5nIHJlcGFpZC4AAAAAAAAMdG90YWxfYXNzZXRzAAAAAAAAAAEAAAAL",
        "AAAAAAAAAAAAAAAMdG90YWxfc2hhcmVzAAAAAAAAAAEAAAAL",
        "AAAAAAAAAAAAAAANX19jb25zdHJ1Y3RvcgAAAAAAAAMAAAAAAAAABWFkbWluAAAAAAAAEwAAAAAAAAAFdG9rZW4AAAAAAAATAAAAAAAAAAZjb25maWcAAAAAB9AAAAAGQ29uZmlnAAAAAAAA",
        "AAAAAAAAADBDYWxsZWQgYnkgdGhlIEZhY3RvcnkgZm9yIGV2ZXJ5IHRpbGwgaXQgZGVwbG95cy4AAAANcmVnaXN0ZXJfdGlsbAAAAAAAAAEAAAAAAAAABHRpbGwAAAATAAAAAA==",
        "AAAAAAAAAI9UaGUgbWVyY2hhbnQgd2hvIG93bnMgYHRpbGxgIGRyYXdzIGFuIGFkdmFuY2Ugb2YgYGFtb3VudGAuIFBhaWQgdG8gdGhlCm1lcmNoYW50J3Mgb3duIGFkZHJlc3MgKG5vdCB0byB0aGUgdGlsbCwgc28gaXQgaXNuJ3QgY291bnRlZCBhcyBhIHNhbGUpLgAAAAAPcmVxdWVzdF9hZHZhbmNlAAAAAAIAAAAAAAAABHRpbGwAAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAABAAAH0AAAAAdBZHZhbmNlAA==",
        "AAAAAAAAAEVDYWxsZWQgYnkgYSByZWdpc3RlcmVkIHRpbGwgcmlnaHQgYWZ0ZXIgaXQgdHJhbnNmZXJyZWQgYGFtb3VudGAgaGVyZS4AAAAAAAAQcmVjb3JkX3JlcGF5bWVudAAAAAIAAAAAAAAABHRpbGwAAAATAAAAAAAAAAZhbW91bnQAAAAAAAsAAAAA" ]),
      options
    )
  }
  public readonly fromJSON = {
    cash: this.txFromJSON<i128>,
        owed: this.txFromJSON<i128>,
        admin: this.txFromJSON<string>,
        limit: this.txFromJSON<i128>,
        repay: this.txFromJSON<null>,
        terms: this.txFromJSON<Terms>,
        token: this.txFromJSON<string>,
        config: this.txFromJSON<Config>,
        review: this.txFromJSON<null>,
        shares: this.txFromJSON<i128>,
        advance: this.txFromJSON<Option<Advance>>,
        at_risk: this.txFromJSON<i128>,
        deposit: this.txFromJSON<i128>,
        factory: this.txFromJSON<Option<string>>,
        reserve: this.txFromJSON<i128>,
        value_of: this.txFromJSON<i128>,
        withdraw: this.txFromJSON<i128>,
        flag_late: this.txFromJSON<null>,
        repay_bps: this.txFromJSON<u32>,
        write_off: this.txFromJSON<null>,
        receivable: this.txFromJSON<i128>,
        set_config: this.txFromJSON<null>,
        add_reserve: this.txFromJSON<null>,
        set_factory: this.txFromJSON<null>,
        till_record: this.txFromJSON<Option<TillRecord>>,
        total_assets: this.txFromJSON<i128>,
        total_shares: this.txFromJSON<i128>,
        register_till: this.txFromJSON<null>,
        request_advance: this.txFromJSON<Advance>,
        record_repayment: this.txFromJSON<null>
  }
}