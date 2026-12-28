#!/usr/bin/env node
// Checks shops before they can borrow from a vault with lender protections.
//
//   npm run shops                          every shop, and where it stands
//   npm run shops -- approve C…TILL        let it borrow
//   npm run shops -- stop C…TILL           no new advances (an open one carries on)
//   npm run shops -- late C…TILL           flag its advance (anyone can, once it is late)
//   npm run shops -- write-off C…TILL      write its advance off (anyone can, once it is time)
//
// Before approving, look at who paid the shop: sales that come from one or two
// wallets, or from the owner, may be the owner's own money going round.
//
// Env: DEPLOYMENT (default deployments/testnet-protected.json), API_URL (the
// API to read the shop list from, default http://localhost:8787), ADMIN (the
// Stellar CLI identity that signs, default mallow-admin or tillfront-admin).
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Account, Address, Contract, Networks, StrKey, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const d = JSON.parse(readFileSync(process.env.DEPLOYMENT ?? join(root, "deployments", "testnet-protected.json"), "utf8"));
const fail = (text) => {
  console.error(text);
  process.exit(1);
};
if (d.capitalConfig.max_shop_bps === undefined) fail("This deployment runs the first vault, which doesn't check shops.");

const [action = "list", till] = process.argv.slice(2);
const calls = {
  approve: ["review", "--approved", "true"],
  stop: ["review", "--approved", "false"],
  late: ["flag_late"],
  "write-off": ["write_off"],
};

if (action === "list") await list();
else {
  if (!calls[action]) fail(`Unknown action "${action}". Use approve, stop, late or write-off.`);
  if (!StrKey.isValidContract(till ?? "")) fail("Give the shop's till address (it starts with C).");
  const [method, ...args] = calls[action];
  const known = (name) => spawnSync("stellar", ["keys", "address", name]).status === 0;
  const admin = process.env.ADMIN ?? ["mallow-admin", "tillfront-admin"].find(known);
  if (!admin) fail("No admin identity in the Stellar CLI. Set ADMIN.");
  const run = spawnSync(
    "stellar",
    ["contract", "invoke", "--network", d.network, "--source-account", admin, "--id", d.capital, "--", method, "--till", till, ...args],
    { stdio: "inherit" },
  );
  process.exit(run.status ?? 1);
}

async function list() {
  const server = new rpc.Server(process.env.RPC_URL ?? "https://soroban-testnet.stellar.org");
  const read = async (method, id) => {
    const tx = new TransactionBuilder(new Account(d.admin, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
      .addOperation(new Contract(d.capital).call(method, new Address(id).toScVal()))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw Error(sim.error);
    return scValToNative(sim.result.retval);
  };
  const api = process.env.API_URL ?? "http://localhost:8787";
  const response = await fetch(api + "/api/tills").catch(() => null);
  if (!response?.ok) fail(`Couldn't read the shops from ${api}. Start the API on this deployment, or set API_URL.`);
  const { tills } = await response.json();
  const money = (v) => "$" + (Number(v) / 1e7).toFixed(2);
  const rows = [];
  for (const t of tills) {
    const [record, advance, terms] = await Promise.all(["till_record", "advance", "terms"].map((m) => read(m, t.till)));
    if (!record) continue;
    rows.push({
      till: t.till,
      sales: money(t.sales),
      orders: t.orders,
      checked: record.approved ? "yes" : record.blocked ? "written off" : "no",
      "can borrow": money(terms.limit),
      owes: advance ? money(advance.principal + advance.fee - advance.repaid) + ["", " (late)", " (written off)"][advance.standing] : "",
    });
  }
  if (rows.length) console.table(rows);
  else console.log("No shops yet.");
}
