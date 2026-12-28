// Mallow keeper.
//
// Every INTERVAL_SECS, for every till the factory has created:
//   1. If tokens were sent straight to the till (wallet transfer, per-order
//      muxed address), call `sync` so they are split and recorded as sales.
//   2. If the idle balance is above the merchant's keep_idle by more than
//      MIN_REBALANCE, call `rebalance` to move it into the yield pool.
//   3. If the vault has late rules (contracts/vault) and the till has stopped
//      repaying its advance, flag it as late, then write it off.
//
// All of these calls are permissionless, so the keeper needs no special rights: it
// only pays transaction fees. Discovered tills are kept in a state file because
// the public RPC only keeps about 7 days of events.
//
// Env: KEEPER_SECRET (required), DEPLOYMENT (default ../../deployments/testnet.json),
//      RPC_URL, NETWORK_PASSPHRASE, INTERVAL_SECS (60), MIN_REBALANCE (10000000 = 1 USDC),
//      STATE_FILE (default ./data/keeper-state.json). Pass --once for a single pass.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import { basicNodeSigner } from "@stellar/stellar-sdk/contract";
import { Client as TillClient } from "@mallow/till";
import { Client as VaultClient, Standing } from "@mallow/vault";
import { tillCreatedEvents, tokenBalance, type ChainConfig } from "./chain.js";

interface Deployment {
  network: string;
  startLedger: number;
  token: string;
  pool: string;
  factory: string;
  capital: string;
  /** The factory the deployment began with. Its tills still need syncing. */
  first?: { factory: string };
  /** The late rules are only there for a vault with lender protections. */
  capitalConfig: { late_after_secs?: number; write_off_after_secs?: number };
}

interface State {
  nextLedger: number;
  tills: Record<string, { merchant: string; ledger: number }>;
}

const env = process.env;
const once = process.argv.includes("--once");
const deploymentPath = resolve(env.DEPLOYMENT ?? "../../deployments/testnet.json");
const statePath = resolve(env.STATE_FILE ?? "./data/keeper-state.json");
const intervalMs = Number(env.INTERVAL_SECS ?? 60) * 1000;
const minRebalance = BigInt(env.MIN_REBALANCE ?? "10000000");

if (!env.KEEPER_SECRET) {
  console.error("KEEPER_SECRET is required (a funded testnet account's secret key).");
  process.exit(1);
}
let keypair: Keypair;
try {
  keypair = Keypair.fromSecret(env.KEEPER_SECRET);
} catch {
  console.error("KEEPER_SECRET is not a valid Stellar secret key (S...).");
  process.exit(1);
}
if (!existsSync(deploymentPath)) {
  console.error(`${deploymentPath} not found. Deploy first: ./scripts/deploy.sh`);
  process.exit(1);
}
const deployment: Deployment = JSON.parse(readFileSync(deploymentPath, "utf8"));
const chain: ChainConfig = {
  rpcUrl: env.RPC_URL ?? "https://soroban-testnet.stellar.org",
  networkPassphrase: env.NETWORK_PASSPHRASE ?? Networks.TESTNET,
};
const signer = basicNodeSigner(keypair, chain.networkPassphrase);

function loadState(): State {
  if (existsSync(statePath)) return JSON.parse(readFileSync(statePath, "utf8"));
  return { nextLedger: deployment.startLedger, tills: {} };
}

function saveState(s: State) {
  mkdirSync(dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(s, null, 2));
}

function till(contractId: string) {
  return new TillClient({
    contractId,
    networkPassphrase: chain.networkPassphrase,
    rpcUrl: chain.rpcUrl,
    publicKey: keypair.publicKey(),
    ...signer,
  });
}

const fmt = (stroops: bigint) => (Number(stroops) / 1e7).toFixed(2);
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

async function discover(state: State) {
  const factories = [deployment.factory, ...(deployment.first ? [deployment.first.factory] : [])];
  const found = await Promise.all(factories.map((f) => tillCreatedEvents(chain, f, state.nextLedger)));
  for (const e of found.flatMap((r) => r.events)) {
    if (!state.tills[e.till]) {
      state.tills[e.till] = { merchant: e.merchant, ledger: e.ledger };
      log(`new till ${e.till} (merchant ${e.merchant})`);
    }
  }
  state.nextLedger = Math.min(...found.map((r) => r.nextLedger));
}

/** Flags or writes off an advance whose shop has stopped repaying. The vault checks the times again. */
async function chase(tillId: string) {
  const { late_after_secs: late, write_off_after_secs: writeOff } = deployment.capitalConfig;
  if (!late || !writeOff) return;
  const vault = new VaultClient({
    contractId: deployment.capital,
    networkPassphrase: chain.networkPassphrase,
    rpcUrl: chain.rpcUrl,
    publicKey: keypair.publicKey(),
    ...signer,
  });
  const advance = (await vault.advance({ till: tillId })).result;
  if (!advance || advance.standing === Standing.WrittenOff) return;
  const quiet = Math.floor(Date.now() / 1000) - Number(advance.paid_at);
  // A few seconds of grace, since the ledger clock trails ours.
  if (quiet >= writeOff + 10) {
    await (await vault.write_off({ till: tillId })).signAndSend();
    log(`${tillId}: wrote off its advance`);
  } else if (quiet >= late + 10 && advance.standing === Standing.Open) {
    await (await vault.flag_late({ till: tillId })).signAndSend();
    log(`${tillId}: flagged its advance as late`);
  }
}

async function service(tillId: string) {
  const t = till(tillId);
  const balance = await tokenBalance(chain, deployment.token, tillId, keypair.publicKey());
  const idle = BigInt((await t.idle()).result);
  if (balance > idle) {
    const tx = await t.sync();
    await tx.signAndSend();
    log(`${tillId}: synced ${fmt(balance - idle)} received outside checkout`);
  }

  const pool = (await t.pool()).result;
  if (!pool) return;
  const idleNow = BigInt((await t.idle()).result);
  const keep = BigInt((await t.keep_idle()).result);
  if (idleNow - keep >= minRebalance) {
    const tx = await t.rebalance();
    await tx.signAndSend();
    log(`${tillId}: moved ${fmt(idleNow - keep)} into the yield pool`);
  }
}

async function pass(state: State) {
  await discover(state);
  saveState(state);
  for (const id of Object.keys(state.tills)) {
    for (const job of [service, chase]) {
      try {
        await job(id);
      } catch (err) {
        log(`${id}: ${(err as Error).message}`);
      }
    }
  }
}

async function main() {
  log(`keeper ${keypair.publicKey()} on ${deployment.network}, factory ${deployment.factory}`);
  const state = loadState();
  for (;;) {
    try {
      await pass(state);
    } catch (err) {
      log(`pass failed: ${(err as Error).message}`);
    }
    if (once) break;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

main();
