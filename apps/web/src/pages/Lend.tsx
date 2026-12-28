import { SimpleHeader, Icon, Dialog, LoadState } from "../components/Workspace";
import { MoneyDialog, Line, Faucet, exact } from "../components/Actions";
import type { ReactNode } from "react";
import { useState } from "react";
import { Link, useOutletContext, useSearchParams } from "react-router-dom";
import { lenderView } from "../lib/workspaces";
import { percentage, positionTotals, vaultHistory } from "../lib/lending";
import { usePoll } from "../components/ui";
import { CrossChainDeposit } from "../components/CrossChain";
import { Businesses, PartialHistory, VaultActivity } from "../components/VaultActivity";
import { capital, firstVault, send, usdcSwap, vault } from "../lib/contracts";
import { tokenBalance } from "../lib/chain";
import { DEPLOYMENT, EXPLORER_CONTRACT, PROTECTION } from "../lib/config";
import { centsText, duration, fromUnits, roundedUsd } from "../lib/money";
import { HideAmounts, Secret, useMask } from "../components/Secret";
import type { Wallet } from "../lib/wallet";

const cfg = DEPLOYMENT.capitalConfig;
const fee = cfg.fee_bps / 100 + "%";
const sharedLoss = PROTECTION
  ? "If a shop never pays back, the safety reserve covers what it can and lenders share the rest."
  : "If a shop never pays back, all lenders share the loss.";

export function Lend() {
  const wallet = useOutletContext<Wallet>();
  const view = lenderView(useSearchParams()[0].get("view"));
  if (view === "activity") return (
    <section><div className="with-eye"><h1>Activity</h1><HideAmounts /></div><VaultActivity address={wallet.address} /></section>
  );
  if (view === "vault") return (
    <section>
      <h1>Vault</h1>
      <VaultFunds total />
      <h2>Shops</h2>
      <Businesses />
    </section>
  );
  return <MyMoney wallet={wallet} />;
}

export function PublicVault({ connect }: { connect: ReactNode }) {
  const [tab, setTab] = useState("How it works");
  const { data: v, error, refresh } = useVault();
  return (
    <>
      <SimpleHeader>
        <Link className="pill" to="/merchant">Sell <Icon name="up" /></Link>
      </SimpleHeader>
      <div className="canvas public-vault">
        <div className="spread">
          <h1>Lend to shops</h1>
          <a className="address vault-link" aria-label="View on Stellar" target="_blank" rel="noreferrer"
            href={EXPLORER_CONTRACT + DEPLOYMENT.capital}>
            <span>View on Stellar</span> <Icon name="up" />
          </a>
        </div>
        {v ? <VaultTotal assets={v.assets} /> : <LoadState label="the vault" error={error} retry={refresh} />}
        <div className="center connect">
          <p>Add money, help shops grow and share the fees they pay. Cash out whenever the vault has the cash.</p>
          {connect}
        </div>
        <div className="tabs">
          {["How it works", "Shops", "Activity"].map((t) => (
            <button aria-pressed={tab === t} key={t} onClick={() => setTab(t)}>{t}</button>
          ))}
        </div>
        <section className="reveal" key={tab}>
          {tab === "Shops" ? <><VaultFunds /><Businesses /></> : tab === "Activity" ? <VaultActivity /> : <HowItWorks />}
        </section>
      </div>
    </>
  );
}

function VaultTotal({ assets }: { assets: bigint }) {
  return (
    <div className="balance">
      <span className="with-eye">Total in the vault <HideAmounts /></span>
      <strong><Secret>{roundedUsd(assets)}</Secret></strong>
      <small>Test USDC from everyone who lends</small>
    </div>
  );
}

function useVault() {
  return usePoll(
    async () => {
      const c = capital();
      const p = vault();
      const [assets, cash, receivable, shares, reserve, late] = await Promise.all([
        c.total_assets().then((x) => BigInt(x.result)),
        c.cash().then((x) => BigInt(x.result)),
        c.receivable().then((x) => BigInt(x.result)),
        c.total_shares().then((x) => BigInt(x.result)),
        p?.reserve().then((x) => BigInt(x.result)),
        p?.at_risk().then((x) => BigInt(x.result)),
      ]);
      return { assets, cash, receivable, shares, reserve, late };
    },
    15000,
    [],
  );
}

/** Where everyone's money is right now. */
function VaultFunds({ total = false }: { total?: boolean }) {
  const { data: v, error, refresh } = useVault();
  if (!v) return <LoadState label="the vault" error={error} retry={refresh} />;
  return (
    <div className="summary">
      {total && <VaultTotal assets={v.assets} />}
      <Line icon="shop" label="Lent to shops now"><Secret>{roundedUsd(v.receivable)}</Secret></Line>
      <Line icon="wallet" label="Ready to lend or cash out"><Secret>{roundedUsd(v.cash)}</Secret></Line>
      {v.reserve !== undefined && (
        <Line icon="earnings" label="Safety reserve" hint="Pays for losses before lenders do"><Secret>{roundedUsd(v.reserve)}</Secret></Line>
      )}
      {!!v.late && (
        <Line icon="shop" label="Late repayments" hint="Left out of the total until shops pay"><Secret>{roundedUsd(v.late)}</Secret></Line>
      )}
      <Line icon="advance" label="Growth since launch" hint="Fees from shops, less any losses">
        {percentage(v.assets - v.shares, v.shares)}
      </Line>
    </div>
  );
}

function HowItWorks() {
  return (
    <>
      <ol className="how">
        <li><b>You add money</b><span>It goes into a vault you share with other lenders.</span></li>
        <li><b>Shops borrow from the vault</b><span>{PROTECTION
          ? "Only shops Mallow has checked, with regular sales, can. First advances are small, and one shop can’t hold more than " + PROTECTION.max_shop_bps / 100 + "% of the vault."
          : "Only shops with regular sales can. This is checked automatically, so you don’t pick a shop."}</span></li>
        <li><b>Shops pay back a little extra</b><span>{cfg.repay_bps / 100}% of each sale goes back into the vault, until they’ve repaid what they borrowed plus a {fee} fee.</span></li>
        <li><b>You share the fee</b><span>{PROTECTION && "A small part goes into a safety reserve. "}Your balance grows by itself. Cash out part or all of it when you like.</span></li>
      </ol>
      <p className="notice small">
        <b>Good to know</b> · {sharedLoss}{" "}
        {PROTECTION && `A shop that repays nothing for ${duration(PROTECTION.late_after_secs)} is marked late, which lowers your balance until it pays. `}
        You can only cash out money that isn’t lent out at that moment. This is test money, and the contracts haven’t been audited.
      </p>
    </>
  );
}

function MyMoney({ wallet }: { wallet: Wallet }) {
  const {
    data: p,
    error,
    refresh,
  } = usePoll(
    async () => {
      const c = capital();
      const f = firstVault();
      const [shares, value, total, assets, cash, bal, xbal, first] = await Promise.all([
        c.shares({ lp: wallet.address }).then((x) => BigInt(x.result)),
        c.value_of({ lp: wallet.address }).then((x) => BigInt(x.result)),
        c.total_shares().then((x) => BigInt(x.result)),
        c.total_assets().then((x) => BigInt(x.result)),
        c.cash().then((x) => BigInt(x.result)),
        tokenBalance(wallet.address),
        DEPLOYMENT.cctp?.swap ? tokenBalance(wallet.address, DEPLOYMENT.cctp.usdc) : Promise.resolve(0n),
        f && Promise.all([f.shares({ lp: wallet.address }), f.value_of({ lp: wallet.address }), f.cash()]).then((all) => {
          const [shares, value, cash] = all.map((x) => BigInt(x.result));
          return { shares, value, cash };
        }),
      ]);
      return { shares, value, total, assets, cash, bal, xbal, first };
    },
    15000,
    [wallet.address],
  );
  const history = usePoll(async () => {
    const [{ events, partial }, status] = await Promise.all([
      vaultHistory(wallet.address),
      fetch("/api/indexer").then((r) => r.ok ? r.json() : null),
    ]);
    const ready = status?.startLedger === DEPLOYMENT.startLedger && status.indexedLedger >= status.startLedger;
    return { events, ready, partial };
  }, 15000, [wallet.address, p?.shares]);

  const mask = useMask();
  const [modal, show] = useState<"deposit" | "withdraw" | "first" | "bridge" | "swap" | null>(null);
  const [busy, lock] = useState(false);
  if (!p) return (
    <>
      <h1>My money</h1>
      <LoadState label="your balance" error={error} retry={refresh} />
    </>
  );
  const close = () => show(null);
  const max = p.value < p.cash ? p.value : p.cash;
  const firstMax = !p.first ? 0n : p.first.value < p.first.cash ? p.first.value : p.first.cash;
  const changed = () => Promise.all([refresh(), history.refresh()]);
  const totals = history.data?.ready
    ? positionTotals(history.data.events, wallet.address, p.shares, p.value)
    : null;
  // The history trails the balance by a few seconds, so never guess at a gain.
  const total = (units?: bigint) => units === undefined
    ? <span className="muted">{history.data || history.error ? "Not ready yet" : "Checking…"}</span>
    : <Secret>{roundedUsd(units)}</Secret>;
  const lost = !!totals && totals.earnings <= -50000n;
  return (
    <>
      <h1>My money</h1>
      <div className="balance" data-guide="balance">
        <span className="with-eye">Your money in the vault <HideAmounts /></span>
        <strong><Secret>{roundedUsd(p.value)}</Secret></strong>
        <small title={mask(exact(p.bal))}><Secret>{roundedUsd(p.bal)}</Secret> test USDC in your wallet</small>
      </div>
      {error && <p role="status">Showing your last known balance. <button className="link" onClick={refresh}>Retry</button></p>}
      <div className="actions">
        <button className="primary" data-guide="deposit" onClick={() => show("deposit")}>
          <Icon name="plus" />
          Add money
        </button>
        <button data-guide="cash-out" aria-describedby="cash-out-hint" disabled={max === 0n} onClick={() => show("withdraw")}>
          <Icon name="up" />
          Cash out
        </button>
      </div>
      <p className="small center cash-out-hint" id="cash-out-hint">
        {p.shares === 0n
          ? "Add money first. You can cash it out here later."
          : max < p.value
            ? <>You can cash out {mask(roundedUsd(max))} now. The rest is lent to shops and frees up as they pay back.</>
            : "You can cash out all of it now."}
      </p>
      {p.first && p.first.value >= 50000n && (
        <div className="notice">
          <p>
            You still have <Secret>{roundedUsd(p.first.value)}</Secret> in Mallow’s first vault, which has stopped lending.
            {firstMax < p.first.value && " Some of it is still with shops and frees up as they pay back."}
          </p>
          <button className="primary" disabled={firstMax === 0n} onClick={() => show("first")}>Cash out from the first vault</button>
        </div>
      )}
      {p.xbal > 0n && (
        <div className="bridgeLinks">
          <button onClick={() => show("swap")}>Add {mask(exact(p.xbal))} from another network</button>
        </div>
      )}
      <div className="summary">
        <Line icon="down" label="You put in">{total(totals?.deposited)}</Line>
        {!!totals && totals.withdrawn > 0n && <Line icon="up" label="You took out">{total(totals.withdrawn)}</Line>}
        <Line icon="earnings" guide="earned" label={lost ? "Lost so far" : "Earned so far"}
          hint={lost ? (PROTECTION ? "A shop is late or didn’t pay back" : "A shop didn’t pay back") : "Already in your balance"}>
          {total(totals?.earnings)}
        </Line>
        <Line icon="wallet" guide="available" label="You can cash out now"><Secret>{roundedUsd(max)}</Secret></Line>
      </div>
      {history.data?.partial && <PartialHistory>Money you added or took out earlier may be missing from these totals.</PartialHistory>}
      <h2>How it works</h2>
      <HowItWorks />
      {modal === "bridge" && (
        <Dialog title="Bring USDC from another network" close={close} busy={busy}>
          <CrossChainDeposit wallet={wallet} onBusy={lock} onArrived={() => void refresh()} />
        </Dialog>
      )}
      {modal === "deposit" && (
        <MoneyDialog
          title="Add money"
          close={close}
          max={p.bal}
          domain="capital"
          action="Add"
          summary={() => (
            <>
              {wallet.kind !== "extension" && p.bal === 0n && (
                <>
                  <p>Your wallet is empty. Fill it with free test money first.</p>
                  <Faucet address={wallet.address} refresh={refresh} label="Get $25 in test USDC" />
                </>
              )}
              <p>
                Shops borrow this money and pay back a {fee} fee, which you share with other lenders. {sharedLoss}
              </p>
              {DEPLOYMENT.cctp?.swap && (
                <button type="button" className="link" onClick={() => show("bridge")}>Bring USDC from another network</button>
              )}
            </>
          )}
          after={<p className="small">Your money is in the vault. You can cash out from My money.</p>}
          submit={async (amount) => {
            const r = await send(capital(wallet).deposit({ lp: wallet.address, amount }), wallet);
            void changed();
            return r;
          }}
        />
      )}
      {modal === "withdraw" && (
        <MoneyDialog
          title="Cash out"
          close={close}
          max={max}
          domain="capital"
          action="Cash out"
          summary={(amount) => (
            <>
              <Line label="Left in the vault">{roundedUsd(p.value > amount ? p.value - amount : 0n)}</Line>
              <p>
                {p.value <= p.cash
                  ? "The money goes to your wallet. To stop lending, choose Use full amount."
                  : "The money goes to your wallet. The rest is lent to shops right now, and you can cash it out as they pay back."}
              </p>
            </>
          )}
          after={
            <p className="small">
              It’s in your wallet now. You can add money again whenever you like.
            </p>
          }
          submit={async (amount) => {
            const shares = amount === p.value ? p.shares : (amount * p.total) / p.assets;
            if (!shares) throw Error("Amount too small to redeem a share.");
            const r = await send(capital(wallet).withdraw({ lp: wallet.address, shares }), wallet);
            void changed();
            return r;
          }}
        />
      )}
      {modal === "first" && p.first && (
        <MoneyDialog
          title="Cash out from the first vault"
          close={close}
          max={firstMax}
          initial={centsText(firstMax)}
          domain="capital"
          action="Cash out"
          summary={() => <p>The money goes to your wallet. You can then add it to the new vault.</p>}
          after={<p className="small">It’s in your wallet now. To lend it again, choose Add money.</p>}
          submit={async (amount) => {
            const { shares: all, value } = p.first!;
            const shares = amount === value ? all : (amount * all) / value;
            if (!shares) throw Error("Amount too small to redeem a share.");
            const r = await send(firstVault(wallet)!.withdraw({ lp: wallet.address, shares }), wallet);
            void changed();
            return r;
          }}
        />
      )}
      {modal === "swap" && (
        <MoneyDialog
          title="Add USDC from another network"
          action="Add"
          domain="swap"
          close={close}
          max={p.xbal}
          initial={fromUnits(p.xbal, 2, 7).replaceAll(",", "")}
          summary={() => (
            <p>Your USDC changes one-to-one into test USDC and goes into the vault. {sharedLoss}</p>
          )}
          submit={async (amount) => {
            const r = await send(
              usdcSwap(wallet)!.deposit({ lp: wallet.address, capital: DEPLOYMENT.capital, amount }),
              wallet,
            );
            void changed();
            return r;
          }}
        />
      )}
    </>
  );
}
