// A 3-month package from subscription to expiry, one simulated day at a time.
// Coach package price 2700 → 12 weeks of 225. Platform fee 200 × 3 = 600.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as flow from "./flow.mjs";
import { advanceDays, reset, stop } from "./stack.mjs";

const keep = process.argv.includes("--keep");

// What the coach does in each billing week: days assigned (of 3), follow-up days,
// and the amount that week should therefore pay.
const PLAN = {
  1: { assign: 3, follow: 3, pays: 225 },
  2: { assign: 3, follow: 1, pays: 150.01 }, // 66.67%
  3: { assign: 3, follow: 0, pays: 112.5 }, // 50%
  4: { assign: 0, follow: 0, pays: 0 }, // nothing assigned
  5: { assign: 2, follow: 3, pays: 0 }, // one day missing: follow-up does not help
  6: { assign: 3, follow: 2, pays: 187.49 }, // 83.33%
  7: { assign: 3, follow: 3, pays: 225 },
  8: { assign: 3, follow: 3, pays: 225 },
  9: { assign: 3, follow: 3, pays: 225 },
  10: { assign: 3, follow: 3, pays: 225 },
  11: { assign: 3, follow: 3, pays: 225 },
  12: { assign: 3, follow: 3, pays: 225 },
};
const TRANSFERS = {
  "2027-01-16": [1, 2],
  "2027-02-01": [3, 4],
  "2027-02-16": [5, 6],
  "2027-03-01": [7, 8],
  "2027-03-16": [9, 10],
  "2027-04-01": [11, 12],
};

const money = (value) => Math.round(value * 100) / 100;
const sum = (values) => money(values.reduce((total, value) => total + value, 0));
const iso = (value) => String(value).slice(0, 10);
const today = () => new Date().toISOString().slice(0, 10);

test("3-month package: subscription → 12 weeks → 6 transfers → expiry", { timeout: 600000 }, async (t) => {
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

  await step("athlete E subscribes to the quarterly package", async () => {
    const subscription = await flow.subscribe("E", "quarterly");
    assert.equal(subscription.status, "pending");
    assert.equal(subscription.coachNetAmount, 2700);
    assert.equal(subscription.platformFee, 600);
    assert.equal(subscription.amount, 3300);
    await assert.rejects(flow.subscribe("E", "monthly"), /already have an active or pending/);
  });

  await step("payment confirmed: 3 months, 12 weeks, only week 1 open", async () => {
    const confirmed = await flow.confirmPayment("E");
    assert.equal(confirmed.status, "active");
    assert.equal(iso(confirmed.startDate), "2027-01-01");
    assert.equal(iso(confirmed.endDate), "2027-03-31");
    const { weeks } = await flow.calendar("E");
    assert.equal(weeks.length, 12);
    assert.deepEqual(weeks.filter((w) => w.isOpen).map((w) => w.weekNumber), [1]);
    assert.equal(iso(weeks[11].endDate), "2027-03-31");
    await flow.createWorkout();
    await assert.rejects(flow.assign("E", 12), /not open for assignment/);
  });

  const paidByWeek = {};
  await step("day by day: assign, follow up, generate and pay on every 1st / 16th", async () => {
    const { weeks } = await flow.calendar("E");
    const report = [];
    for (;;) {
      const date = today();
      const week = weeks.find((w) => iso(w.startDate) <= date && date <= iso(w.endDate));
      if (week) {
        const plan = PLAN[week.weekNumber];
        const dayInWeek = (Date.parse(date) - Date.parse(iso(week.startDate))) / 86400000;
        if (dayInWeek === 0 && plan.assign) {
          await flow.assign("E", week.weekNumber, [1, 2, 3].slice(0, plan.assign));
          await flow.completeWorkout("E", week.weekNumber, 1);
        }
        if (dayInWeek < plan.follow) await flow.followUp("E");
      }

      if (TRANSFERS[date]) {
        const expected = TRANSFERS[date];
        const results = await flow.generatePayouts(date);
        assert.equal(results[0].status, "created", `${date}: ${JSON.stringify(results)}`);
        const payout = await flow.payoutDetails(results[0].payoutId);
        const eligible = payout.lineItems.filter((item) => item.isEligible);
        for (const item of eligible) {
          assert.ok(expected.includes(item.weekIndex), `${date} paid unexpected week ${item.weekIndex}`);
          assert.equal(paidByWeek[item.weekIndex], undefined, `week ${item.weekIndex} paid twice`);
          paidByWeek[item.weekIndex] = item.allocatedAmount;
        }
        for (const number of expected) {
          assert.equal(paidByWeek[number] ?? 0, PLAN[number].pays, `${date} week ${number}`);
        }
        assert.equal(payout.amount, sum(expected.map((n) => PLAN[n].pays)), date);
        assert.equal((await flow.markPaid(payout._id)).status, "paid");
        report.push({ transfer: date, weeks: expected.join(" + "), paid: payout.amount });
      }

      if (date === "2027-04-01") break;
      await advanceDays(1);
    }
    console.table(report);
  });

  await step("after expiry: every pound is either paid or explained as withheld", async () => {
    const { items, summary } = await flow.withheld();
    console.table(
      Object.entries(PLAN).map(([number, plan]) => ({
        week: Number(number),
        assigned: `${plan.assign}/3`,
        followUp: plan.follow,
        paid: paidByWeek[number] ?? 0,
        withheld: items.find((item) => item.weekIndex === Number(number))?.withheldAmount ?? 0,
        reason: items.find((item) => item.weekIndex === Number(number))?.reason ?? "",
      }))
    );
    const paid = sum(Object.values(paidByWeek));
    assert.equal(paid, 2025);
    assert.equal(summary.totalWithheld, 675);
    assert.equal(money(paid + summary.totalWithheld), 2700);
    // App fee 600 on a 2700 coach share: 675 withheld carries 150 of it.
    assert.equal(summary.totalPlatformFee, 150);
    assert.equal(summary.totalAthleteAmount, 825);
  });

  await step("coach history and admin totals agree; nothing left to pay", async () => {
    const payouts = await flow.listPayouts();
    assert.equal(payouts.length, 6);
    assert.ok(payouts.every((payout) => payout.status === "paid"));
    const history = await flow.paymentHistory();
    assert.equal(sum(history.months.map((month) => month.totalPaid)), 2025);
    const months = await flow.payoutMonths();
    assert.equal(sum(months.map((month) => month.totalAmount)), 2025);
    assert.equal(sum(months.map((month) => month.platformProfit)), 450); // 600 − 150 withheld fee
    const finance = await flow.financeSummary();
    assert.deepEqual(
      [finance.totalCollected, finance.platformProfit, finance.paidToCoaches, finance.owedToCoaches, finance.athleteShare],
      [3300, 450, 2025, 0, 825]
    );
    const upcoming = await flow.upcomingPayouts();
    assert.equal(upcoming.totalAmount, 0);
    await assert.rejects(flow.calendar("E"), /No active subscription/);
    await assert.rejects(flow.subscribe("E", "weekly"), /cannot subscribe weekly after a longer plan/);
  });
});

after(async () => {
  if (keep) console.log("Demo left running for the dashboard. Stop it with: npm run stop");
  else await stop();
});
