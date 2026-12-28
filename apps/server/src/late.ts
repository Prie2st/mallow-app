// Late rules on the hosted app, where no keeper runs (see apps/keeper).
//
// The vault lets anyone flag an advance that has stopped being repaid, and later
// write it off. This looks at every open advance and does either once it is due.
// The vault checks the times itself, so a wrong guess here only wastes a call.
import { Account, Address, BASE_FEE, Contract, Keypair, Networks, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import type { StoredEvent } from "./indexer.js";
import { MAX_FEE, enqueue } from "./relay.js";

export interface LateRules {
  late_after_secs?: number;
  write_off_after_secs?: number;
}

interface Advance {
  paid_at: bigint;
  /** 0 open, 1 late, 2 written off */
  standing: number;
}

/** A few seconds of grace, since the ledger clock trails ours. */
const GRACE = 10;

/** The call that is due for an advance, if any. */
export function due(advance: Advance | null, rules: LateRules, now = Date.now()): "flag_late" | "write_off" | null {
  const { late_after_secs: late, write_off_after_secs: writeOff } = rules;
  if (!advance || !late || !writeOff || advance.standing === 2) return null;
  const quiet = Math.floor(now / 1000) - Number(advance.paid_at) - GRACE;
  if (quiet >= writeOff) return "write_off";
  return quiet >= late && advance.standing === 0 ? "flag_late" : null;
}

/** Tills that still owe the vault and haven't been written off, from each one's latest loan event. */
export const openLoans = (events: StoredEvent[]) =>
  events
    .filter((e) => e.kind === "advance" || e.kind === "late" || (e.kind === "repayment" && String(e.data.remaining) !== "0"))
    .map((e) => String(e.data.till));

export async function chaseLate(server: rpc.Server, vault: string, rules: LateRules, payer: Keypair, loans: StoredEvent[]) {
  const contract = new Contract(vault);
  for (const till of openLoans(loans)) {
    const arg = new Address(till).toScVal();
    const read = new TransactionBuilder(new Account(payer.publicKey(), "0"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(contract.call("advance", arg))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(read);
    if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error("Vault unavailable");
    const method = due(scValToNative(sim.result.retval) as Advance | null, rules);
    if (!method) continue;
    await enqueue(async () => {
      const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: MAX_FEE, networkPassphrase: Networks.TESTNET })
        .addOperation(contract.call(method, arg))
        .setTimeout(60)
        .build();
      const ready = await server.prepareTransaction(tx);
      ready.sign(payer);
      const sent = await server.sendTransaction(ready);
      if (sent.status === "ERROR") throw new Error("Transaction rejected");
      const done = await server.pollTransaction(sent.hash);
      console.log(`${method} ${till}: ${done.status}`);
    });
  }
}
