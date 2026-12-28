import assert from "node:assert/strict";
import test from "node:test";
import { due, openLoans } from "../src/late.js";
import type { StoredEvent } from "../src/indexer.js";

const DAY = 86_400;
const rules = { late_after_secs: DAY, write_off_after_secs: 7 * DAY };
const now = 1_800_000_000_000;
const quiet = (secs: number, standing = 0) => ({ paid_at: BigInt(now / 1000 - secs), standing });

test("an advance is flagged, then written off, only once each is due", () => {
  assert.equal(due(quiet(DAY), rules, now), null, "leaves room for the ledger clock");
  assert.equal(due(quiet(DAY + 10), rules, now), "flag_late");
  assert.equal(due(quiet(3 * DAY, 1), rules, now), null, "already late");
  assert.equal(due(quiet(7 * DAY + 10, 1), rules, now), "write_off");
  assert.equal(due(quiet(7 * DAY + 10), rules, now), "write_off");
  assert.equal(due(quiet(99 * DAY, 2), rules, now), null, "already written off");
  assert.equal(due(null, rules, now), null);
  assert.equal(due(quiet(99 * DAY), {}, now), null, "a vault without late rules");
});

test("only shops that still owe are checked", () => {
  const e = (kind: string, till: string, data = {}) => ({ kind, data: { till, ...data } }) as unknown as StoredEvent;
  const events = [
    e("advance", "A"), e("repayment", "B", { remaining: "5" }), e("repayment", "C", { remaining: "0" }),
    e("late", "D", { remaining: "5" }), e("written_off", "E", { remaining: "5" }), e("repaid_in_full", "F"),
  ];
  assert.deepEqual(openLoans(events), ["A", "B", "D"]);
});
