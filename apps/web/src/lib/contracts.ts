import { Client as TillClient } from "@mallow/till";
import { Client as CapitalClient } from "@mallow/capital";
import { Client as FactoryClient } from "@mallow/factory";
import { Client as SwapClient } from "@mallow/usdc-swap";
import { Client as VaultClient } from "@mallow/vault";
import type { contract } from "@stellar/stellar-sdk";
import { DEPLOYMENT, PROTECTION, NETWORK_PASSPHRASE, RPC_URL } from "./config";
import { VIEW_ONLY } from "./viewOnly";
import type { Wallet } from "./wallet";

// The most we'd pay to get into a busy ledger (0.01 test XLM). The network only
// charges the going rate, and can drop transactions that bid the minimum.
const MAX_FEE = "100000";

// A smart-account (passkey) wallet can't be a transaction source; its calls are
// built with any funded account as source and resubmitted by the relayer.
const base = (w?: Wallet) => ({
  networkPassphrase: NETWORK_PASSPHRASE,
  rpcUrl: RPC_URL,
  ...(w && w.kind !== "passkey" ? { publicKey: w.address, signTransaction: w.signTransaction, fee: MAX_FEE } : {}),
  // Demo wallets sign at once, so a dropped transaction can expire quickly and be
  // retried. Browser wallets keep the default, since people need time to approve.
  ...(w?.kind === "demo" ? { timeoutInSeconds: 60 } : {}),
  ...(w && w.kind === "passkey" ? { publicKey: DEPLOYMENT.admin } : {}),
});

export const till = (id: string, w?: Wallet) => new TillClient({ contractId: id, ...base(w) });
/** The vault with lender protections; null if this deployment runs the first vault. */
export const vault = (w?: Wallet) =>
  PROTECTION ? new VaultClient({ contractId: DEPLOYMENT.capital, ...base(w) }) : null;
/** Either vault, through the calls they share. */
export const capital = (w?: Wallet) =>
  (vault(w) as unknown as CapitalClient | null) ?? new CapitalClient({ contractId: DEPLOYMENT.capital, ...base(w) });
/** The vault the app began with. It has stopped lending, but still takes repayments and pays lenders back. */
export const firstVault = (w?: Wallet) =>
  DEPLOYMENT.first ? new CapitalClient({ contractId: DEPLOYMENT.first.capital, ...base(w) }) : null;
export const factory = (w?: Wallet) => new FactoryClient({ contractId: DEPLOYMENT.factory, ...base(w) });

/** A merchant's till, from either factory. */
export async function tillOf(merchant: string) {
  const first = DEPLOYMENT.first && new FactoryClient({ contractId: DEPLOYMENT.first.factory, ...base() });
  const [now, before] = await Promise.all([factory().till_of({ merchant }), first?.till_of({ merchant })]);
  return now.result ?? before?.result;
}

// A till keeps the vault it was opened with.
const vaults = new Map<string, string>();
/** True for a till that belongs to the first vault, so it can't take a new advance. */
export async function onFirstVault(tillId: string) {
  if (!DEPLOYMENT.first) return false;
  if (!vaults.has(tillId)) vaults.set(tillId, (await till(tillId).capital()).result);
  return vaults.get(tillId) === DEPLOYMENT.first.capital;
}
/** Testnet USDC swap (CCTP USDC -> till token); null if not deployed or not needed. */
export const usdcSwap = (w?: Wallet) =>
  DEPLOYMENT.cctp?.swap ? new SwapClient({ contractId: DEPLOYMENT.cctp.swap, ...base(w) }) : null;

/**
 * Signs and submits a contract call. Returns the tx hash and, for browser/demo
 * wallets, the value returned by the contract (passkey submissions go through
 * the relayer, which only reports the hash).
 */
export async function send<T>(
  p: Promise<contract.AssembledTransaction<T>>,
  wallet?: Wallet,
): Promise<{ result?: T; hash?: string }> {
  if (wallet?.kind === "viewer") {
    p.catch(() => {});
    throw new Error(VIEW_ONLY);
  }
  const tx = await p;
  if (wallet?.submit) {
    const { hash } = await wallet.submit(tx as contract.AssembledTransaction<unknown>);
    return { hash };
  }
  try {
    const sent = await tx.signAndSend();
    return { result: sent.result, hash: sent.sendTransactionResponse?.hash };
  } catch (e) {
    // A till buckets sales by period. If a period ends between simulation and
    // execution, the call touches a key that wasn't simulated: simulate again once.
    if (!/outside of the footprint/.test(String(e))) throw e;
    await tx.simulate();
    const sent = await tx.signAndSend();
    return { result: sent.result, hash: sent.sendTransactionResponse?.hash };
  }
}
