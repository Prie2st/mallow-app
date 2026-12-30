import { useState } from "react";
import { Icon, LoadState } from "./Workspace";
import { usePoll } from "./ui";
import { EXPLORER_CONTRACT, EXPLORER_TX, PROTECTION } from "../lib/config";
import { vault } from "../lib/contracts";
import { Standing } from "@mallow/vault";
import { shortAddr, roundedUsd, usd } from "../lib/money";
import { tillInfo } from "../lib/tillinfo";
import { Secret, useMask } from "./Secret";
import { historyLimit, latestLoans, owing, personalEvents, rankBusinesses, vaultHistory, type VaultEvent } from "../lib/lending";

interface TillRow {
  till: string;
  merchant: string;
  sales: string;
  tips: string;
  refunds: string;
  orders: number;
  /** Run by our own script. */
  demo?: boolean;
}

/** Tills that belong to another vault. They never change, so ask about each one once. */
const elsewhere = new Set<string>();

/** What the vault thinks of a shop. Null on the first vault, or if it can't be read. */
async function standingOf(till: string) {
  const v = vault();
  if (!v || elsewhere.has(till)) return null;
  try {
    const record = await v.till_record({ till });
    if (!record.result) {
      elsewhere.add(till);
      return null;
    }
    const standing = (await v.advance({ till })).result?.standing;
    if (standing === Standing.WrittenOff) return "Written off";
    if (standing === Standing.Late) return "Late";
    return record.result.approved ? "Checked by Mallow" : "Not checked, so it can’t borrow";
  } catch {
    return null;
  }
}

/** Shown when this copy of the app was set up after Stellar dropped the vault's first events. */
export function PartialHistory({ children }: { children: string }) {
  return <p className="muted small">{children} Stellar’s test network only keeps about 7 days of activity.</p>;
}

export function VaultActivity({ address }: { address?: string }) {
  const [mine, setMine] = useState(!!address);
  const mask = useMask();
  const { data, error, refresh } = usePoll(async () => {
    const [all, own] = await Promise.all([vaultHistory(), address ? vaultHistory(address) : null]);
    return { all, own };
  }, 15000, [address]);
  if (!data) return <LoadState label="activity" error={error} retry={refresh} />;
  const events = mine && address && data.own ? personalEvents(data.own.events, address) : data.all.events;
  return (
    <>
      {address && (
        <div className="tabs">
          <button aria-pressed={mine} onClick={() => setMine(true)}>Mine</button>
          <button aria-pressed={!mine} onClick={() => setMine(false)}>Everyone</button>
        </div>
      )}
      {error && <button className="link" onClick={refresh}>Couldn’t refresh. Retry</button>}
      {events.length === 0 ? (
        <p className="muted">{mine ? "Nothing yet. Money you add or cash out shows here." : "Nothing yet."}</p>
      ) : (
        <ul className="activity">
          {events.map((e, index) => (
            <li className="vault-event" key={e.tx + index}>
              <div className="spread">
                <span>
                  {mine ? (e.kind === "deposit" ? "You added " : "You cashed out ") + mask(roundedUsd(BigInt(String(e.data.amount)))) : describe(e, mask)}
                  <small>{new Date(e.time).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}</small>
                </span>
                <a className="small" aria-label="View transaction" href={EXPLORER_TX + e.tx} target="_blank" rel="noreferrer">
                  <span>View transaction</span><Icon name="up" />
                </a>
              </div>
            </li>
          ))}
        </ul>
      )}
      {!mine && events.length >= historyLimit && <p className="muted small">Showing the latest {historyLimit}.</p>}
      {data.all.partial && <PartialHistory>Older activity isn’t shown here.</PartialHistory>}
    </>
  );
}

export function Businesses() {
  const { data, error, refresh } = usePoll(
    async () => {
      const [response, loans] = await Promise.all([fetch("/api/tills"), latestLoans()]);
      if (!response.ok) throw Error("Businesses are unavailable.");
      const directory: { tills: TillRow[]; unlisted: number; partial?: boolean } = await response.json();
      const debts = owing(loans);
      const tills = await Promise.all(directory.tills.map(async (t) => ({
        ...t, owes: debts.get(t.till) ?? 0n, name: await tillInfo(t.till).then((i) => i.name).catch(() => null),
      })));
      const { listed, hidden } = rankBusinesses(tills);
      const checked = await Promise.all(listed.map(async (t) => ({ ...t, standing: await standingOf(t.till) })));
      const here = checked.filter((t) => !elsewhere.has(t.till));
      return { listed: here, hidden, older: checked.length - here.length, unlisted: directory.unlisted, partial: !!directory.partial };
    },
    30000,
    [],
  );
  if (!data) return <LoadState label="shops" error={error} retry={refresh} />;
  const { listed, hidden, older } = data;
  return (
    <div className="merchants">
      <p data-guide="businesses">{PROTECTION
        ? "Shops can borrow from the vault once Mallow has checked them and they have regular sales."
        : "Every shop here can borrow from the vault once it has regular sales."} You lend to the vault, not to one shop.</p>
      {listed.length === 0 && <p>{data.partial ? "No new shops yet." : "No shops yet."}</p>}
      {listed.length > 0 && <table className="table">
        <thead>
          <tr>
            <th>Shop</th>
            <th>Sales</th>
            <th>Still owes</th>
          </tr>
        </thead>
        <tbody>
          {listed.map((t) => (
            <tr key={t.till}>
              <td>
                <a title={t.till} href={EXPLORER_CONTRACT + t.till} target="_blank" rel="noreferrer">
                  {t.name ?? shortAddr(t.till)}
                </a>
                {t.demo && <small>Automated demo shop</small>}
                {t.standing && <small>{t.standing}</small>}
              </td>
              <td>
                <Secret>{usd(t.sales)}</Secret>
                {BigInt(t.refunds) > 0n && <small><Secret>{usd(t.refunds)}</Secret> refunded</small>}
              </td>
              <td>{t.owes > 0n ? <Secret>{roundedUsd(t.owes)}</Secret> : "–"}</td>
            </tr>
          ))}
        </tbody>
      </table>}
      <p className="muted small">
        {listed.length > 0 && `${data.partial ? "Sales" : "All-time sales"} in test USDC. Still owes includes the fee.`}
        {older > 0 && ` ${older} ${older === 1 ? "shop uses" : "shops use"} Mallow’s first vault, so ${older === 1 ? "it isn’t" : "they aren’t"} listed here.`}
        {hidden > 0 && ` ${hidden} unnamed ${hidden === 1 ? "till" : "tills"} with no sales ${hidden === 1 ? "isn’t" : "aren’t"} listed.`}
        {data.unlisted > 0 && ` ${data.unlisted} ${data.unlisted === 1 ? "business chose" : "businesses chose"} not to be listed.`}
      </p>
      {data.partial && <PartialHistory>Shops that opened earlier aren’t shown here.</PartialHistory>}
    </div>
  );
}

function describe(e: VaultEvent, mask: (amount: string) => string): string {
  const d = e.data;
  const till = shortAddr(String(d.till ?? ""));
  switch (e.kind) {
    case "advance":
      return `Shop ${till} borrowed ${mask(usd(String(d.principal)))} · ${mask(usd(String(d.fee)))} fee`;
    case "repayment":
      return `Shop ${till} paid back ${mask(roundedUsd(BigInt(String(d.amount))))} · ${mask(usd(String(d.remaining)))} to go`;
    case "repaid_in_full":
      return `Shop ${till} finished paying back`;
    case "written_off":
      return `Shop ${till} didn’t pay back · ${mask(usd(String(d.principal_lost)))} lost` +
        (BigInt(String(d.covered ?? 0)) > 0n ? ` · ${mask(usd(String(d.covered)))} paid by the reserve` : "");
    case "late":
      return `Shop ${till} is late · ${mask(usd(String(d.remaining)))} to go`;
    case "reviewed":
      return d.approved ? `Mallow checked shop ${till}` : `Mallow stopped shop ${till} from borrowing again`;
    case "reserve_added":
      return `${shortAddr(String(d.from))} added ${mask(roundedUsd(BigInt(String(d.amount))))} to the safety reserve`;
    case "deposit":
      return `Lender ${shortAddr(String(d.lp))} added ${mask(roundedUsd(BigInt(String(d.amount))))}`;
    case "withdraw":
      return `Lender ${shortAddr(String(d.lp))} cashed out ${mask(roundedUsd(BigInt(String(d.amount))))}`;
    default:
      return e.kind;
  }
}
