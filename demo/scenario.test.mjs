// Full cycle against the isolated demo: subscribe → confirm → assign → follow-up → payout.
// Expected money is derived by hand from the rules (coach price 1000/month, base share 50%).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as flow from "./flow.mjs";
import { advanceDays, reset, stop } from "./stack.mjs";

const keep = process.argv.includes("--keep");

const WEEK = 250; // 1000 / 4, and also the weekly plan's 1000 / 4 for its single week
const ONE_OF_THREE = 166.68; // 250 × (50 + 50 × 1/3 = 66.67%)
const NONE_FOLLOWED = 125; // 250 × 50%

const money = (value) => Math.round(value * 100) / 100;
const today = () => new Date().toISOString().slice(0, 10);
const goTo = async (date) => {
  const days = Math.round((Date.parse(date) - Date.parse(today())) / 86400000);
  if (days > 0) await advanceDays(days);
  assert.equal(today(), date);
};
const itemsOf = (payout, key) =>
  payout.lineItems.filter((item) => String(item.athleteId) === flow.state().athletes[key].id);
const paidByWeek = (payout, key) =>
  Object.fromEntries(itemsOf(payout, key).filter((i) => i.isEligible).map((i) => [i.weekIndex, i.allocatedAmount]));

const generateAndFetch = async (date) => {
  const results = await flow.generatePayouts(date);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "created", JSON.stringify(results));
  return flow.payoutDetails(results[0].payoutId);
};

// Each step depends on the previous one, so stop at the first failure.
test("subscription → follow-up → payout cycle", { timeout: 600000 }, async (t) => {
  let failed = false;
  const step = async (name, fn) => {
    if (failed) return;
    await t.test(name, async () => {
      try {
        await fn();
      } catch (error) {
        failed = true;
        throw error;
      }
    });
  };

  await step("fresh isolated environment", async () => {
    await reset();
    assert.equal(today(), "2027-01-01");
  });

  await step("athletes subscribe; duplicate subscription is rejected", async () => {
    const monthly = await flow.subscribe("A", "monthly");
    assert.equal(monthly.status, "pending");
    assert.equal(monthly.amount, 1200); // 1000 + 20% platform fee
    assert.equal(monthly.coachNetAmount, 1000);
    await flow.subscribe("B", "monthly");
    const weekly = await flow.subscribe("C", "weekly");
    assert.equal(weekly.amount, 300);
    await flow.subscribe("D", "monthly"); // never confirmed
    await assert.rejects(flow.subscribe("A", "monthly"), /already have an active or pending/);
  });

  await step("admin confirms payments", async () => {
    for (const key of ["A", "B", "C"]) {
      assert.equal((await flow.confirmPayment(key)).status, "active");
    }
  });

  await step("week 1: coach assigns; closed week is refused", async () => {
    await flow.createWorkout();
    await flow.assign("A", 1);
    await flow.assign("B", 1);
    await flow.assign("C", 1, [1, 2]); // day 3 left empty on purpose
    await assert.rejects(flow.assign("A", 3), /not open for assignment/);
    await flow.completeWorkout("A", 1, 1);
  });

  await step("week 1: follow-up (A on 3 days, B on 1 day)", async () => {
    await flow.followUp("A");
    await flow.followUp("A"); // twice the same day counts once
    await flow.followUp("B");
    await goTo("2027-01-02");
    await flow.followUp("A");
    await goTo("2027-01-03");
    await flow.followUp("A");
  });

  await step("week 2: opens near the end of week 1; weekly plan expires", async () => {
    await goTo("2027-01-06");
    await flow.assign("A", 2);
    await flow.assign("B", 2);
    await goTo("2027-01-08");
    await flow.followUp("A");
    await flow.followUp("B");
    await goTo("2027-01-09");
    await flow.followUp("A");
    await goTo("2027-01-10");
    await flow.followUp("A");
  });

  let first;
  await step("payout of 16 January: full, partial and unassigned weeks", async () => {
    await goTo("2027-01-16");
    first = await generateAndFetch("2027-01-16");
    console.table(flow.lineItemRows(first.lineItems));
    assert.deepEqual(paidByWeek(first, "A"), { 1: WEEK, 2: WEEK });
    assert.deepEqual(paidByWeek(first, "B"), { 1: ONE_OF_THREE, 2: ONE_OF_THREE });
    assert.deepEqual(paidByWeek(first, "C"), {});
    assert.deepEqual(paidByWeek(first, "D"), {});
    assert.equal(first.amount, money(2 * WEEK + 2 * ONE_OF_THREE));
  });

  await step("withheld report explains the unpaid money", async () => {
    const { summary } = await flow.withheld();
    // Amounts are for the athlete: withheld coach share plus the app fee on it (20%).
    const withFee = (share) => money(share + money(share * 0.2));
    assert.equal(summary.byReason.partial_follow_up.amount, money(2 * withFee(money(WEEK - ONE_OF_THREE))));
    assert.equal(summary.byReason.no_assignment.amount, withFee(WEEK)); // athlete C
  });

  await step("mark paid once; repeating does not pay twice", async () => {
    const paid = await flow.markPaid(first._id);
    assert.equal(paid.status, "paid");
    assert.equal((await flow.markPaid(first._id)).paidAt, paid.paidAt);
    const again = await flow.generatePayouts("2027-01-16");
    assert.equal(again[0].reason, "already_paid", JSON.stringify(again));
    assert.equal((await flow.listPayouts()).length, 1);
  });

  await step("weeks 3 and 4: B gets no follow-up, then no week 4 training", async () => {
    await flow.assign("A", 3);
    await flow.assign("B", 3);
    for (const date of ["2027-01-16", "2027-01-17", "2027-01-18"]) {
      await goTo(date);
      await flow.followUp("A");
    }
    await goTo("2027-01-22");
    await flow.assign("A", 4);
    for (const date of ["2027-01-24", "2027-01-25", "2027-01-26"]) {
      await goTo(date);
      await flow.followUp("A");
    }
  });

  await step("payout of 1 February: only unpaid weeks", async () => {
    await goTo("2027-02-01");
    const second = await generateAndFetch("2027-02-01");
    console.table(flow.lineItemRows(second.lineItems));
    assert.deepEqual(paidByWeek(second, "A"), { 3: WEEK, 4: WEEK });
    assert.deepEqual(paidByWeek(second, "B"), { 3: NONE_FOLLOWED });
    assert.deepEqual(paidByWeek(second, "C"), {});
    assert.equal(second.amount, money(2 * WEEK + NONE_FOLLOWED));
    assert.equal((await flow.markPaid(second._id)).status, "paid");

    const { summary } = await flow.withheld();
    // Again including the 20% app fee on each withheld share.
    const withFee = (share) => money(share + money(share * 0.2));
    assert.equal(
      summary.byReason.partial_follow_up.amount,
      money(2 * withFee(money(WEEK - ONE_OF_THREE)) + withFee(NONE_FOLLOWED))
    );
    assert.equal(summary.byReason.no_assignment.amount, 2 * withFee(WEEK)); // C week 1 + B week 4
  });
});

after(async () => {
  if (keep) console.log("Demo left running for the dashboard. Stop it with: npm run stop");
  else await stop();
});
