// Admin stops active subscriptions. Monthly plan: athlete pays 1200 (coach 1000 + fee 200),
// 4 weeks of 250: 01-07, 08-15, 16-23, 24-31 January.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as flow from "./flow.mjs";
import { advanceDays, reset, stop } from "./stack.mjs";

const keep = process.argv.includes("--keep");
const REASON = "SECRET-REASON athlete is injured";
const iso = (value) => String(value).slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);
const advanceTo = async (date) => {
  while (today() < date) await advanceDays(1);
};

test("admin stops subscriptions and athletes are owed the cancelled weeks", { timeout: 600000 }, async (t) => {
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

  const athletes = ["A", "C", "D"];
  const NAMES = { A: "Ahmed", C: "Chady", D: "Dina" };
  const keyOf = (name) => athletes.find((key) => name.startsWith(NAMES[key]));
  const workWeek = async (week, keys = athletes) => {
    for (const key of keys) await flow.assign(key, week);
    for (let day = 0; day < 3; day += 1) {
      for (const key of keys) await flow.followUp(key);
      await advanceDays(1);
    }
  };
  const lineItem = (payout, key, week) =>
    payout.lineItems.find((item) => keyOf(item.athleteName) === key && item.weekIndex === week);

  await step("three athletes subscribe; week 1 is worked and paid", async () => {
    await reset();
    for (const key of athletes) {
      await flow.subscribe(key);
      await flow.confirmPayment(key);
    }
    await flow.createWorkout();
    await workWeek(1);
    await advanceTo("2027-01-08");
    const [result] = await flow.generatePayouts("2027-01-16");
    assert.equal(result.amount, 750);
    await flow.markPaid(result.payoutId);
  });

  let draftId;
  await step("week 2 finishes unpaid; a draft for the next transfer includes week 3", async () => {
    await workWeek(2);
    await advanceTo("2027-01-16");
    await flow.assign("C", 3);
    await flow.assign("D", 3);
    const [result] = await flow.generatePayouts("2027-02-01");
    draftId = result.payoutId;
    assert.equal(lineItem(await flow.payoutDetails(draftId), "C", 3).allocatedAmount, 125);
  });

  await step("invalid requests are refused", async () => {
    await assert.rejects(flow.stopSubscription("A", "2027-01-16", "  "), /reason is required/);
    await assert.rejects(flow.stopSubscription("A", "2027-02-05", REASON), /must be between/);
    await assert.rejects(flow.stopSubscription("A", "2027-01-05", REASON), /Earliest stop date is 2027-01-08/);
  });

  await step("A stopped today: 600 owed to the athlete, expired at once", async () => {
    const quote = await flow.stopPreview("A", "2027-01-16");
    assert.deepEqual(
      [quote.refundedWeeks, quote.refundAmount, quote.refundCoachShare, quote.refundPlatformFee],
      [2, 600, 500, 100]
    );
    const result = await flow.stopSubscription("A", "2027-01-16", REASON);
    assert.equal(result.status, "expired");
    assert.equal(result.stop.isScheduled, false);
    await assert.rejects(flow.calendar("A"), /No active subscription/);
    await assert.rejects(flow.stopSubscription("A", "2027-01-20", REASON), /already stopped/);
  });

  await step("C stopped mid week 3: the existing draft no longer pays that week", async () => {
    await flow.stopSubscription("C", "2027-01-18", REASON);
    const draft = await flow.payoutDetails(draftId);
    assert.equal(lineItem(draft, "C", 3).isEligible, false);
    assert.equal(lineItem(draft, "C", 3).ineligibleReason, "subscription_stopped");
    assert.equal(lineItem(draft, "D", 3).isEligible, true);
    assert.equal(draft.amount, 125);
  });

  await step("D scheduled: still active until the date, freeze refused", async () => {
    const result = await flow.stopSubscription("D", "2027-01-24", REASON);
    assert.equal(result.status, "active");
    assert.equal(result.stop.isScheduled, true);
    assert.equal(result.stop.refundAmount, 300);
    await assert.rejects(flow.freeze("D", "2027-01-20", "2027-01-22"), /scheduled to stop/);
    await assert.rejects(flow.stopSubscription("D", "2027-01-24", REASON), /already stopped/);
  });

  await step("coach is notified once per stop, without the reason", async () => {
    const answer = await flow.coachNotifications();
    const list = (answer.data?.notifications ?? answer.data ?? answer.notifications).filter(
      (item) => item.type === "subscription_stopped"
    );
    assert.equal(list.length, 3);
    assert.ok(list.some((item) => item.message.includes("2027-01-24")));
    assert.ok(!JSON.stringify(answer).includes("SECRET-REASON"));
    assert.ok(!JSON.stringify(await flow.appExpiredViews("A")).includes("SECRET-REASON"));
  });

  await step("admin pages show the refunds and net finance totals", async () => {
    const { data, summary } = await flow.stopped();
    assert.equal(data.length, 3);
    assert.deepEqual(
      [summary.totalRefund, summary.fromCoachShare, summary.fromPlatformFee],
      [1500, 1250, 250]
    );
    assert.ok(data.every((row) => row.reason === REASON));
    const finance = await flow.financeSummary();
    assert.deepEqual(
      [finance.totalCollected, finance.platformProfit, finance.owedToCoaches, finance.athleteShare],
      [3600, 350, 1000, 1500]
    );
    const months = await flow.payoutMonths();
    assert.equal(months.reduce((sum, month) => sum + month.platformProfit, 0), 350);
    const payments = await flow.adminPayments();
    assert.equal(payments.filter((payment) => payment.stop).length, 3);
  });

  await step("after the date D expires; the coach keeps every finished week", async () => {
    await advanceTo("2027-02-01");
    const { data } = await flow.stopped();
    assert.ok(data.every((row) => row.isScheduled === false));
    assert.equal(iso(data[0].stopDate), "2027-01-24");

    const [result] = await flow.generatePayouts("2027-02-01");
    const payout = await flow.payoutDetails(result.payoutId);
    const paid = payout.lineItems
      .filter((item) => item.isEligible)
      .map((item) => `${keyOf(item.athleteName)}${item.weekIndex}:${item.allocatedAmount}`)
      .sort();
    // Week 2 of all three, plus D's week 3: it finished before D's stop (assigned, no follow-up).
    assert.deepEqual(paid, ["A2:250", "C2:250", "D2:250", "D3:125"]);
    await flow.markPaid(payout._id);

    const withheld = await flow.withheld();
    assert.deepEqual(
      withheld.items.map((item) => `${keyOf(item.athlete.name)}${item.weekIndex}`).sort(),
      ["D3"]
    );
    // 3000 coach money = 750 + 875 paid + 125 withheld (D3) + 1250 refunded.
    assert.equal(withheld.summary.totalWithheld, 125);
    // The 25 app fee on D3 now belongs to the athlete: 350 − 25.
    const finance = await flow.financeSummary();
    assert.deepEqual(
      [finance.totalCollected, finance.platformProfit, finance.paidToCoaches, finance.owedToCoaches, finance.athleteShare],
      [3600, 325, 1625, 0, 1650]
    );
  });

  await step("marking transfers lowers what athletes are owed, once only", async () => {
    // A's stop refund (600) and D's withheld week 3 (125 + 25 fee).
    assert.equal((await flow.markTransferred("stop", "A")).amount, 600);
    assert.equal((await flow.markTransferred("withheld", "D", 3)).amount, 150);
    await assert.rejects(flow.markTransferred("stop", "A"), /Already marked/);
    await assert.rejects(flow.markTransferred("withheld", "D", 3), /Already marked/);
    await assert.rejects(flow.markTransferred("withheld", "D", 1), /No withheld money/);

    const finance = await flow.financeSummary();
    assert.deepEqual(
      [finance.athleteShare, finance.paidToAthletes, finance.owedToAthletes, finance.totalCollected],
      [1650, 750, 900, 3600]
    );
    const refunds = await flow.stopped();
    assert.deepEqual([refunds.summary.totalTransferred, refunds.summary.totalPending], [600, 900]);
    assert.equal(refunds.data.filter((row) => row.transfer).length, 1);
    const held = await flow.withheld();
    assert.deepEqual([held.summary.totalTransferred, held.summary.totalPending], [150, 0]);
  });
});

after(async () => {
  if (keep) console.log("Demo left running for the dashboard. Stop it with: npm run stop");
  else await stop();
});
