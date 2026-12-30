#!/usr/bin/env node
// Runs Mallow's demo shops, so the live app has something to look at.
//
// Three shops, a customer for each and one lender, all played by this script on
// Stellar testnet. Every run makes a sale in each shop (at the counter or in its
// online store) and moves earlier orders along. Now and then it refunds, borrows,
// lends or cashes out. The transactions are real testnet transactions, but the
// trade isn't: the same test money goes round. The app labels these shops as
// automated demos and leaves them out of its totals.
//
//   DEMO_SEED=… node scripts/demo-shops.mjs          one round
//   DEMO_SEED=… node scripts/demo-shops.mjs --who    the addresses, as used in deployments/testnet.json
//
// Env: DEMO_SEED (required, any long random text; every demo wallet comes from it),
//      API_URL (default the hosted app), RPC_URL, DEPLOYMENT.
// A shop can borrow once the admin has approved it: npm run shops -- approve C…
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account, Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, TransactionBuilder,
  nativeToScVal, rpc, scValToNative,
} from "@stellar/stellar-sdk";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const deployment = JSON.parse(readFileSync(process.env.DEPLOYMENT ?? join(root, "deployments", "testnet.json"), "utf8"));
if (deployment.network !== "testnet") throw new Error("The demo shops only run on testnet.");
const seed = process.env.DEMO_SEED ?? "";
if (seed.length < 32) {
  console.error("Set DEMO_SEED to a random text of at least 32 characters.");
  process.exit(1);
}
const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const API = (process.env.API_URL ?? "https://mallowpay.vercel.app") + "/api";
const PHOTOS = "orbit-cafe"; // the demo menus reuse our own product photos

const USDC = 10_000_000n;
const HOUR = 3_600_000;
const now = Date.now();
/** The last days of the demo only repay, so no lender is left with an open advance. */
const until = Date.parse(deployment.demo?.until ?? "2027-02-01");
const closing = now > until - 48 * HOUR;

const item = (name, cents, category, description) => ({ name, cents, category, description });
const croissant = item("Butter croissant", 250, "Bakery", "Baked this morning.");
const roll = item("Cinnamon roll", 300, "Bakery", "Soft, warm and sticky.");
const cookies = item("Chocolate cookies", 200, "Bakery", "Two to a bag.");
const flatWhite = item("Flat white", 350, "Coffee", "Double shot, steamed milk.");
const coldBrew = item("Cold brew", 400, "Coffee", "Steeped overnight.");
const matcha = item("Iced matcha", 450, "Tea", "Whisked to order.");
const shops = [
  { id: "cedar", name: "Cedar Lane Bakery (demo)", slug: "demo-cedar-lane-bakery", menu: [croissant, roll, cookies] },
  { id: "harbour", name: "Harbour Coffee (demo)", slug: "demo-harbour-coffee", menu: [flatWhite, coldBrew, cookies], saves: true },
  { id: "willow", name: "Willow Tea Room (demo)", slug: "demo-willow-tea-room", menu: [matcha, croissant, roll] },
];
const notes = ["No sugar, please.", "Collecting at noon.", "Extra napkins, thank you.", "Could you warm it up?"];

const key = (name) => Keypair.fromRawEd25519Seed(createHash("sha256").update(`mallow demo ${name} ${seed}`).digest());
const pick = (list) => list[Math.floor(Math.random() * list.length)];
const chance = (n) => Math.random() < 1 / n;
const usd = (units) => "$" + (Number(units) / 1e7).toFixed(2);
const min = (a, b) => (a < b ? a : b);
const say = (who, text) => console.log(`${who}: ${text}`);

// ------------------------------------------------------------------ network

// Testnet turns lookups away when it's busy. Ask again, but never send a transaction twice.
const plainFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const faucet = String(url).includes("/faucet");
  const once = faucet || String(init?.body ?? "").includes('"sendTransaction"');
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await plainFetch(url, { signal: AbortSignal.timeout(faucet ? 90_000 : 30_000), ...init });
      if (once || attempt === 4 || (response.status !== 429 && response.status < 500)) return response;
    } catch (e) {
      if (once || attempt === 4) throw e;
    }
    await new Promise((r) => setTimeout(r, 700 * attempt));
  }
};
const server = new rpc.Server(RPC_URL);

const address = (value) => new Address(value).toScVal();
const i128 = (value) => nativeToScVal(BigInt(value), { type: "i128" });
const u64 = (value) => nativeToScVal(BigInt(value), { type: "u64" });

async function read(contract, method, ...args) {
  const tx = new TransactionBuilder(new Account(deployment.admin, "0"), { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contract).call(method, ...args))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error.split("\n")[0]}`);
  return scValToNative(sim.result.retval);
}

/** Signs and sends one operation, and waits for it. A failed transaction changed nothing, so it's tried again. */
async function submit(from, operation, tries = 3) {
  const contractCall = operation.body.type === "invokeHostFunction";
  const tx = new TransactionBuilder(await server.getAccount(from.publicKey()), { fee: "100000", networkPassphrase: Networks.TESTNET })
    .addOperation(operation)
    .setTimeout(60)
    .build();
  const ready = contractCall ? await server.prepareTransaction(tx) : tx;
  ready.sign(from);
  const sent = await server.sendTransaction(ready);
  if (sent.status === "ERROR") throw new Error("Transaction rejected");
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status === "SUCCESS") return sent.hash;
  if (done.status === "FAILED" && tries > 1) return submit(from, operation, tries - 1);
  throw new Error(`Transaction ${done.status} ${sent.hash}`);
}
const call = (from, contract, method, ...args) => submit(from, new Contract(contract).call(method, ...args));
const balance = async (who) => BigInt(await read(deployment.token, "balance", address(who)));
const pay = (from, to, amount) => call(from, deployment.token, "transfer", address(from.publicKey()), address(to), i128(amount));

async function api(path, method = "GET", data, session) {
  const response = await fetch(API + path, {
    method,
    headers: { "Content-Type": "application/json", ...(session && { Authorization: "Bearer " + session }) },
    body: data && JSON.stringify(data),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${method} ${path.split("/").slice(0, 3).join("/")}: ${result?.error ?? response.status}`);
  return result;
}

// -------------------------------------------------------------------- setup

async function openAccount(wallet) {
  const account = await server.getAccount(wallet.publicKey()).catch(() => null);
  if (!account) {
    const response = await fetch("https://friendbot.stellar.org?addr=" + wallet.publicKey());
    if (!response.ok) throw new Error("Friendbot unavailable");
  }
  const holds = await balance(wallet.publicKey()).then(() => true, () => false);
  if (holds) return;
  const [code, issuer] = (await read(deployment.token, "name")).split(":");
  await submit(wallet, Operation.changeTrust({ asset: new Asset(code, issuer) }));
}

const tillOf = (owner) => read(deployment.factory, "till_of", address(owner.publicKey()));

async function openShop(shop, owner) {
  let till = await tillOf(owner);
  if (!till) {
    await call(owner, deployment.factory, "create_till", address(owner.publicKey()));
    till = await tillOf(owner);
    await call(owner, till, "set_name", nativeToScVal(shop.name));
    say(shop.name, "opened a till, " + till);
  }
  return till;
}

/** Proves the owner's wallet to the store API. The signed envelope can't be used on the ledger. */
async function signIn(owner, till) {
  const { challenge } = await api("/commerce/challenge", "POST", { address: owner.publicKey(), till });
  const tx = new TransactionBuilder(new Account(owner.publicKey(), "-1"), {
    fee: BASE_FEE, networkPassphrase: Networks.TESTNET, timebounds: { minTime: 0, maxTime: 0 },
  })
    .addOperation(Operation.manageData({ name: "Mallow store login", value: Buffer.from(challenge.slice(13), "hex") }))
    .build();
  tx.sign(owner);
  return (await api("/commerce/session", "POST", { challenge, signature: tx.toXDR() })).session;
}

async function stockStore(shop, session) {
  await api("/commerce/manage/shop", "PUT", {
    name: shop.name,
    slug: shop.slug,
    description: "An automated demo shop on Stellar testnet. Its sales are made by a script, with test money.",
    pickup: "Demo only. There is nothing to collect.",
    published: true,
  }, session);
  const photos = await api("/commerce/shops/" + PHOTOS).then((s) => s.products, () => []); // a local copy has none
  for (const product of [...shop.menu].reverse()) {
    const photo = photos.find((p) => p.name === product.name)?.photo;
    const image = photo && (await fetch(API + "/commerce/photo/" + photo));
    await api("/commerce/manage/product", "PUT", {
      ...product, active: true, stock: null,
      ...(image?.ok && { image: `data:${image.headers.get("content-type")};base64,${Buffer.from(await image.arrayBuffer()).toString("base64")}` }),
    }, session);
  }
  say(shop.name, "published its store");
}

// ---------------------------------------------------------------- one round

const paidInFull = (o) => o.payment && BigInt(o.payment.amount) === BigInt(o.cents) * 100_000n;

/** Collects what is ready, and gets the older paid orders ready. The newest one waits, so there is always something to prepare. */
async function prepareOrders(shop, orders, session) {
  const open = orders.filter((o) => paidInFull(o) && o.payment.refunded === "0").sort((a, b) => a.created - b.created);
  const move = (o, stage) => api("/commerce/manage/order/" + o.key, "PUT", { stage }, session);
  for (const o of open.filter((o) => o.fulfillment === "ready")) await move(o, "completed");
  const waiting = open.filter((o) => o.fulfillment === "new");
  for (const o of waiting.slice(0, -1)) await move(o, "ready");
  if (open.length) say(shop.name, `${waiting.length} orders waiting`);
}

async function buy(shop, till, products, customer) {
  const chosen = products.filter(() => chance(2)).slice(0, 3);
  let items = (chosen.length ? chosen : [pick(products)]).map((p) => ({ id: p.id, cents: p.cents, quantity: chance(3) ? 2 : 1 }));
  const funds = await balance(customer.publicKey());
  const affordable = (list) => BigInt(list.reduce((sum, i) => sum + i.cents * i.quantity, 0)) * 115_000n <= funds; // with the largest tip
  if (!affordable(items)) items = [{ ...items[0], quantity: 1 }];
  if (!affordable(items)) throw new Error("the customer is out of test money");
  const online = (Math.floor(now / (HOUR / 2)) + shops.indexOf(shop)) % 2 === 0;
  let order = { id: String(Date.now()), cents: items.reduce((sum, i) => sum + i.cents * i.quantity, 0) };
  let path;
  if (online) {
    const { key } = await api("/commerce/checkout/" + till, "POST", { key: randomUUID(), items, note: chance(3) ? pick(notes) : "" });
    path = `/commerce/order/${till}/${key}`;
    ({ order } = await api(path));
  }
  const amount = BigInt(order.cents) * 100_000n;
  const tip = (amount * BigInt(pick([0, 0, 10, 15]))) / 100n;
  const hash = await call(customer, till, "pay_tip", address(customer.publicKey()), u64(order.id), i128(amount), i128(tip));
  if (path) await api(path);
  say(shop.name, `${online ? "online order" : "counter sale"} of ${usd(amount)}${tip ? ` and a ${usd(tip)} tip` : ""} ${hash}`);
}

async function refund(shop, till, orders, owner) {
  const order = pick(orders.filter((o) => paidInFull(o) && o.payment.refunded === "0" && o.fulfillment === "completed"));
  if (!order) return;
  const amount = BigInt(Math.min(...order.lines.map((l) => l.cents))) * 100_000n;
  say(shop.name, `refunded ${usd(amount)} ${await call(owner, till, "refund", u64(order.id), i128(amount))}`);
}

async function borrow(shop, till, owner) {
  const [advance, terms] = await Promise.all([read(deployment.capital, "advance", address(till)), read(deployment.capital, "terms", address(till))]);
  if (advance && closing) {
    const owed = min(advance.principal + advance.fee - advance.repaid, await balance(owner.publicKey()));
    if (owed > 0n) say(shop.name, `repaid ${usd(owed)} ${await call(owner, deployment.capital, "repay", address(owner.publicKey()), address(till), i128(owed))}`);
  } else if (!advance && !closing && terms.limit >= 5n * USDC) {
    const amount = (terms.limit / USDC) * USDC;
    say(shop.name, `borrowed ${usd(amount)} ${await call(owner, deployment.capital, "request_advance", address(till), i128(amount))}`);
  }
}

/** Sends takings back to the shop's customer, so the same test money keeps going round. */
async function recycle(shop, till, owner, customer) {
  if (shop.saves) {
    if ((await read(till, "keep_idle")) === 0n) await call(owner, till, "set_keep_idle", i128(10n * USDC));
    if ((await read(till, "idle")) > 14n * USDC) await call(owner, till, "rebalance");
  }
  const inTill = await read(till, "balance");
  if (inTill > 45n * USDC) {
    const amount = inTill - 20n * USDC;
    say(shop.name, `withdrew ${usd(amount)} ${await call(owner, till, "withdraw", address(owner.publicKey()), i128(amount))}`);
  }
  const spare = (await balance(owner.publicKey())) - 5n * USDC;
  if (spare > 5n * USDC && !closing) await pay(owner, customer.publicKey(), spare);
}

async function runShop(shop) {
  const owner = key(shop.id + " owner"), customer = key(shop.id + " customer");
  await Promise.all([openAccount(owner), openAccount(customer)]);
  const till = await openShop(shop, owner);
  const session = await signIn(owner, till);
  let store = await api("/commerce/manage", "GET", undefined, session);
  if (!store.shop?.products.length) {
    await stockStore(shop, session);
    store = await api("/commerce/manage", "GET", undefined, session);
  }
  // The customers have their own money. The faucet is for visitors, so it's the last resort.
  if ((await balance(customer.publicKey())) < 5n * USDC) {
    await api("/faucet", "POST", { address: customer.publicKey() }).catch((e) => say(shop.name, e.message));
  }
  // One step failing shouldn't stop the others.
  const steps = [
    () => prepareOrders(shop, store.orders, session),
    async () => {
      await buy(shop, till, store.shop.products, customer);
      traded = true;
    },
    () => chance(12) && refund(shop, till, store.orders, owner),
    () => borrow(shop, till, owner),
    () => recycle(shop, till, owner, customer),
  ];
  let traded = false;
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      say(shop.name, "✗ " + e.message);
    }
  }
  await api("/commerce/session", "DELETE", undefined, session).catch(() => {});
  return traded;
}

async function runLender() {
  const lender = key("lender"), me = address(lender.publicKey());
  await openAccount(lender);
  const [value, cash, wallet] = await Promise.all([
    read(deployment.capital, "value_of", me), read(deployment.capital, "cash"), balance(lender.publicKey()),
  ]);
  if (value < 40n * USDC && wallet >= 10n * USDC) {
    const amount = min(wallet - 5n * USDC, 90n * USDC);
    say("Demo lender", `added ${usd(amount)} ${await call(lender, deployment.capital, "deposit", me, i128(amount))}`);
  } else if (chance(8)) {
    if (chance(2) && wallet >= 5n * USDC) {
      say("Demo lender", `added $5.00 ${await call(lender, deployment.capital, "deposit", me, i128(5n * USDC))}`);
    } else if (value >= 60n * USDC && cash >= 10n * USDC) {
      const shares = ((await read(deployment.capital, "shares", me)) * 5n * USDC) / value;
      say("Demo lender", `cashed out $5.00 ${await call(lender, deployment.capital, "withdraw", me, i128(shares))}`);
    }
  }
}

if (process.argv.includes("--who")) {
  const rows = await Promise.all(shops.map(async (shop) => {
    const owner = key(shop.id + " owner");
    return { name: shop.name, slug: shop.slug, owner: owner.publicKey(), till: await tillOf(owner), customer: key(shop.id + " customer").publicKey() };
  }));
  console.log(JSON.stringify({ lender: key("lender").publicKey(), shops: rows }, null, 2));
} else if (now > until) {
  console.log("The demo has ended.");
  process.exitCode = 3; // tells the schedule to stop
} else {
  const results = await Promise.allSettled([...shops.map(runShop), runLender()]);
  for (const r of results) if (r.status === "rejected") console.error("✗ " + (r.reason?.stack ?? r.reason));
  // Testnet has bad moments, and the next round picks up what this one missed. Only a round with no trade at all is a failure.
  if (results.slice(0, shops.length).every((r) => r.status === "rejected" || !r.value)) process.exitCode = 1;
}
