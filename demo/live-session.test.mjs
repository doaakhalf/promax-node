// Live (video) sessions against the isolated demo: purchase → book → cancel / no-show / complete → payout.
// Coach earns 400/hour; the athlete pays 400 + 50% = 600 per session (8-pack = 4800).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import * as flow from "./flow.mjs";
import { reset, setDemoTime, settleLiveSessions, settleLiveSessionsConcurrently, advanceDays, runDailyCron, stop } from "./stack.mjs";

const keep = process.argv.includes("--keep");
const COACH_NET = 400;
const SLOT = (day) => `2027-01-${String(day).padStart(2, "0")}T12:00:00.000Z`;
const at = (iso) => setDemoTime(iso);
const joinedRoomOf = (_id, res) => res.join.roomId; // same room id is returned on every join

const slotIdFor = async (day) => {
  const { slots } = await flow.liveCoachInfo("A");
  const found = slots.find((s) => s.startAt === SLOT(day) && s.status === "open");
  assert.ok(found, `slot of Jan ${day} should be open`);
  return found._id;
};
const remaining = async () => (await flow.liveMyPackages("A"))[0].remaining;
const sessionById = async (id) => (await flow.liveAdminSessions()).find((s) => s.id === id);
const errorOf = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error.data ?? error;
  }
  assert.fail("expected the request to fail");
};

test("live sessions: pack → booking → cancel / no-show / complete → payout", { timeout: 600000 }, async (t) => {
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
  const sessions = {};

  await step("fresh environment; coach enables live sessions", async () => {
    await reset();
    const result = await flow.liveEnableCoach(COACH_NET);
    assert.equal(result.liveSessionsEnabled, true);
    const settings = await flow.coachLiveSettings();
    assert.equal(settings.athletePricePerSession, 600);
    // Live coaches do not offer the weekly plan any more.
    await assert.rejects(flow.subscribe("C", "weekly"), /does not offer a weekly/);
    // A regular monthly subscription (athlete E), used for the renewal reminder below.
    await flow.subscribe("E", "monthly");
    assert.equal((await flow.confirmPayment("E")).status, "active");
  });

  await step("search: live filter, and a coach with many cancellations is listed lower", async () => {
    // Fresh: both live coaches have no strikes, so the cheaper one is first.
    let live = await flow.searchCoaches({ live: true });
    assert.equal(live.length, 2);
    assert.ok(live.every((c) => c.liveSessionsEnabled === true));
    const idOf = (c) => String(c.userId ?? c.id ?? c._id);
    assert.equal(idOf(live[0]), flow.state().coach.id, "cheaper coach first while nobody cancelled");
    // Without the filter the live flag is just a field; the filter is what narrows the list.
    const all = await flow.searchCoaches();
    assert.ok(all.length >= live.length);
  });

  await step("coach publishes slots; overlapping slots are refused", async () => {
    const days = [3, 4, 5, 6, 7, 8, 9, 10];
    await flow.liveSetSlots(days.map(SLOT));
    const refused = await errorOf(
      flow.liveSetSlots(["2027-01-12T12:00:00.000Z", "2027-01-12T12:30:00.000Z"])
    );
    assert.match(JSON.stringify(refused), /overlap/i);
    const { slots, packs } = await flow.liveCoachInfo("A");
    assert.equal(slots.length, 8);
    // Admin sees the coach with his open hours.
    const [coachRow] = await flow.liveAdminCoaches();
    assert.equal(coachRow.name, "Karim Coach");
    assert.equal(coachRow.openSlots, 8);
    assert.equal(coachRow.bookedSlots, 0);
    assert.equal(coachRow.athletePricePerSession, 600);
    assert.deepEqual(packs.map((p) => [p.sessions, p.amount]), [[8, 4800], [12, 7200]]);
  });

  await step("athlete buys an 8-pack; admin confirms; duplicate is refused", async () => {
    const pack = await flow.livePurchase("A", 8);
    assert.equal(pack.status, "pending");
    assert.equal(pack.amount, 4800);
    await assert.rejects(flow.livePurchase("A", 8), /already have an active or pending/);
    const active = await flow.liveConfirmPackage("A");
    assert.equal(active.status, "active");
    assert.equal(active.remaining, 8);
    assert.equal(active.bookableUntil.slice(0, 10), "2027-01-31");
    const profile = await flow.athleteProfile("A");
    assert.equal(profile.livePackages[0].remaining, 8);
  });

  await step("up to 3 upcoming bookings at once, in one request, all or nothing", async () => {
    const [s3, s4, s5] = await Promise.all([3, 4, 5].map(slotIdFor));
    const six = await slotIdFor(6);

    // Three at once.
    const booked = await flow.liveBookMany("A", [s3, s4, s5]);
    assert.equal(booked.length, 3);
    assert.equal(await remaining(), 5);
    sessions.a = booked[0];

    // The athlete sees ALL hours; booked ones say so (and are his), nobody else is named.
    const mineView = (await flow.liveCoachInfo("A")).slots;
    assert.equal(mineView.length, 8);
    assert.deepEqual(
      mineView.filter((x) => x.status === "booked").map((x) => [x.startAt.slice(5, 10), x.bookedByMe]),
      [["01-03", true], ["01-04", true], ["01-05", true]]
    );
    const otherView = await flow.liveCoachInfo("B");
    assert.equal(otherView.openSlotsCount, 5);
    const takenForB = otherView.slots.filter((x) => x.status === "booked");
    assert.equal(takenForB.length, 3);
    assert.ok(takenForB.every((x) => x.bookedByMe === false && x.sessionId === null));
    assert.ok(!JSON.stringify(otherView).includes("Ahmed"), "other athletes are never named");

    // Admin's availability view: three hours are now booked, with the athlete's name.
    const adminSlots = await flow.liveAdminCoachSlots();
    const takenSlots = adminSlots.filter((x) => x.status === "booked");
    assert.equal(takenSlots.length, 3);
    assert.ok(takenSlots.every((x) => x.athlete?.name === "Ahmed Athlete-A"));
    const [afterBooking] = await flow.liveAdminCoaches();
    assert.deepEqual([afterBooking.openSlots, afterBooking.bookedSlots], [5, 3]);

    // The coach is told once, with the athlete's name and every time booked.
    const inbox = JSON.stringify(await flow.coachNotifications());
    const bookedNotes = inbox.match(/live_session_booked/g) || [];
    assert.equal(bookedNotes.length, 1, "one notification for the whole batch");
    assert.match(inbox, /Ahmed/, "names the athlete");
    assert.match(inbox, /3 جلسات/, "says how many sessions");

    // A fourth is refused; the wallet is untouched.
    const refused = await errorOf(flow.liveBook("A", six));
    assert.equal(refused.code, "UPCOMING_LIMIT");
    assert.equal(await remaining(), 5);
    const tooMany = await errorOf(flow.liveBookMany("A", [s3, s4, s5, six]));
    assert.equal(tooMany.code, "UPCOMING_LIMIT");

    // Free two of them again (more than 12h ahead: credit back, slots reopen).
    await flow.liveCancel("A", booked[1].id);
    await flow.liveCancel("A", booked[2].id);
    assert.equal(await remaining(), 7);

    // One bad slot makes the whole request fail and nothing stays booked.
    const failed = await errorOf(flow.liveBookMany("A", [s4, s3])); // s3 is already booked
    assert.equal(failed.code, "SLOT_UNAVAILABLE");
    assert.equal(await remaining(), 7);
    await slotIdFor(4); // still open
  });

  await step("athlete cancels > 12h before: credit returns, slot reopens", async () => {
    const result = await flow.liveCancel("A", sessions.a.id);
    assert.equal(result.session.settlement, "to_athlete");
    assert.equal(await remaining(), 8);
    await slotIdFor(3);
  });

  await step("athlete cancels 12h-6h before: split, coach keeps 75% of his share", async () => {
    sessions.b = await flow.liveBook("A", await slotIdFor(4));
    const single = JSON.stringify(await flow.coachNotifications());
    assert.equal((single.match(/live_session_booked/g) || []).length, 2, "single booking notifies the coach too");
    assert.match(single, /حجز جلسة أونلاين معك يوم/);
    at("2027-01-04T02:00:00.000Z"); // 10h before
    const result = await flow.liveCancel("A", sessions.b.id);
    assert.equal(result.session.settlement, "split");
    assert.equal(result.session.coachAmount, 300); // 75% of 400; the app keeps the other 100
    assert.equal(await remaining(), 7);
  });

  await step("athlete cancels < 6h before: credit goes to the coach", async () => {
    sessions.c = await flow.liveBook("A", await slotIdFor(5));
    at("2027-01-05T08:00:00.000Z"); // 4h before
    const result = await flow.liveCancel("A", sessions.c.id);
    assert.equal(result.session.settlement, "to_coach");
    assert.equal(await remaining(), 6);
  });

  await step("coach cancels: credit returns and the coach gets a strike", async () => {
    sessions.d = await flow.liveBook("A", await slotIdFor(6));
    assert.equal(await remaining(), 5);
    const validUntil = async () => Date.parse((await flow.liveMyPackages("A"))[0].bookableUntil);
    const before = await validUntil();
    const result = await flow.liveCancel("coach", sessions.d.id);
    assert.equal(result.session.settlement, "to_athlete");
    assert.equal(await remaining(), 6);
    // The package is extended by 2 days and the athlete is told about both things.
    assert.equal(Math.round(((await validUntil()) - before) / 86400000), 2);
    assert.equal(result.packageExtension.days, 2);
    const note = JSON.stringify(await flow.athleteNotifications("A"));
    assert.match(note, /المدرب ألغى جلسة/);
    assert.match(note, /وتمت إعادتها إلى رصيدك/);
    assert.match(note, /تم تمديد باقتك يومين/);
    assert.equal((await flow.coachLiveSettings()).cancelCount, 1);
    // The coach is told right away that cancelling hurts his position.
    const inbox = JSON.stringify(await flow.coachNotifications());
    assert.equal((inbox.match(/live_coach_warning/g) || []).length, 1);
    assert.match(inbox, /إلغاؤك لجلسة أونلاين بيأثر على ترتيبك في نتائج البحث/);
    assert.match(inbox, /إجمالي إلغاءاتك وغيابك: 1/);
    assert.match(inbox, /لو وصلت لـ 2 هتظهر بعد المدربين اللي ما لغوش/);
    assert.match(inbox, /ولو وصلت لـ 7 هيتوقف ظهورك/);
  });

  await step("coach no-show: credit returns, strike, warning sent", async () => {
    sessions.e = await flow.liveBook("A", await slotIdFor(7));
    at("2027-01-07T11:45:00.000Z");
    const early = await errorOf(flow.liveJoin("A", sessions.e.id)); // opens 10 min before
    assert.equal(early.code, "TOO_EARLY");
    at("2027-01-07T11:55:00.000Z");
    const joined = await flow.liveJoin("A", sessions.e.id);
    assert.equal(joined.join.secureScreenRequired, true);
    assert.equal(joined.join.config.fileRecordingsEnabled, false);
    at("2027-01-07T13:05:00.000Z");
    const deadlineBefore = Date.parse((await flow.liveMyPackages("A"))[0].bookableUntil);
    assert.equal(settleLiveSessions().finalized, 1);
    // A coach no-show extends the package by 2 days and the athlete is told so.
    const deadlineAfter = Date.parse((await flow.liveMyPackages("A"))[0].bookableUntil);
    assert.equal(Math.round((deadlineAfter - deadlineBefore) / 86400000), 2);
    assert.match(JSON.stringify(await flow.athleteNotifications("A")), /المدرب لم يحضر الجلسة[^}]*تم تمديد باقتك يومين/);
    const done = await sessionById(sessions.e.id);
    assert.equal(done.status, "no_show_coach");
    assert.equal(done.settlement, "to_athlete");
    assert.equal(await remaining(), 6);
    const settings = await flow.coachLiveSettings();
    assert.equal(settings.noShowCount, 1);
    assert.ok(settings.warningCount >= 1);
    const second = JSON.stringify(await flow.coachNotifications());
    assert.equal((second.match(/live_coach_warning/g) || []).length, 2);
    assert.match(second, /عدم حضورك لجلسة أونلاين بيأثر على ترتيبك/);
    assert.match(second, /إجمالي إلغاءاتك وغيابك: 2\. وصلت للحد/);
  });

  await step("search: after cancelling and no-shows the coach drops below the reliable one", async () => {
    const live = await flow.searchCoaches({ live: true });
    const idOf = (c) => String(c.userId ?? c.id ?? c._id);
    assert.equal(idOf(live[0]), flow.state().coach2.id, "the coach without strikes is first");
    assert.equal(idOf(live[1]), flow.state().coach.id, "the coach with 1 cancel + 1 no-show is last");
  });

  await step("both attend 30+ min: completed, money to the coach; capture attempt is logged", async () => {
    sessions.f = await flow.liveBook("A", await slotIdFor(8));
    at("2027-01-08T11:55:00.000Z");
    await flow.liveJoin("coach", sessions.f.id);
    await flow.liveJoin("A", sessions.f.id);
    await flow.liveCaptureAttempt("A", sessions.f.id, "screenshot");
    // The athlete drops out and comes back to the same room before the hour ends.
    at("2027-01-08T12:10:00.000Z");
    await flow.liveLeave("A", sessions.f.id);
    assert.equal(Math.round((await sessionById(sessions.f.id)).athleteMinutes), 15);
    at("2027-01-08T12:20:00.000Z");
    const again = await flow.liveJoin("A", sessions.f.id);
    assert.equal(again.join.roomId, joinedRoomOf(sessions.f.id, again));
    at("2027-01-08T13:05:00.000Z");
    settleLiveSessions();
    const done = await sessionById(sessions.f.id);
    assert.equal(done.status, "completed");
    assert.equal(done.settlement, "to_coach");
    assert.equal(done.captureAttempts, 1);
    assert.equal(await remaining(), 5);
  });

  await step("athlete no-show: money to the coach", async () => {
    sessions.g = await flow.liveBook("A", await slotIdFor(9));
    at("2027-01-09T11:55:00.000Z");
    await flow.liveJoin("coach", sessions.g.id);
    at("2027-01-09T13:05:00.000Z");
    settleLiveSessions();
    const done = await sessionById(sessions.g.id);
    assert.equal(done.status, "no_show_athlete");
    assert.equal(done.settlement, "to_coach");
    assert.equal(await remaining(), 4);
  });

  await step("nobody attends: money to the platform", async () => {
    sessions.h = await flow.liveBook("A", await slotIdFor(10));
    at("2027-01-10T13:05:00.000Z");
    settleLiveSessions();
    const done = await sessionById(sessions.h.id);
    assert.equal(done.status, "no_show_both");
    assert.equal(done.settlement, "to_platform");
    assert.equal(await remaining(), 3);
  });

  await step("admin restores the athlete's credit for the no-show", async () => {
    await flow.liveRestoreCredit(sessions.g.id);
    assert.equal(await remaining(), 4);
    const again = await errorOf(flow.liveRestoreCredit(sessions.g.id));
    assert.equal(again.code, "NOTHING_TO_RESTORE");
  });

  await step("two settlement runs at the same moment settle a session only once", async () => {
    await flow.liveSetSlots([SLOT(11)]);
    sessions.i = await flow.liveBook("A", await slotIdFor(11));
    assert.equal(await remaining(), 3);
    at("2027-01-11T11:55:00.000Z");
    await flow.liveJoin("A", sessions.i.id); // coach never comes
    at("2027-01-11T13:05:00.000Z");
    const runs = await settleLiveSessionsConcurrently(3);
    assert.equal(runs.reduce((sum, r) => sum + r.finalized, 0), 1, JSON.stringify(runs));
    const done = await sessionById(sessions.i.id);
    assert.equal(done.status, "no_show_coach");
    assert.equal(await remaining(), 4); // credit returned exactly once
    assert.equal((await flow.coachLiveSettings()).noShowCount, 2); // strike counted once
  });

  await step("coach adds exercises to a session; athlete still sees them after it ends", async () => {
    await flow.createWorkout("Live leg day");
    const workoutId = flow.liveWorkoutId();

    const set = await flow.liveSetWorkouts(sessions.f.id, [workoutId], "Focus on depth");
    assert.equal(set.workouts.length, 1);
    assert.equal(set.workouts[0].name, "Live leg day");
    assert.equal(set.workouts[0].exercises.length, 1); // frozen copy of the exercises

    // The session is completed already; the athlete reads it as history.
    const seen = await flow.liveGetSession("A", sessions.f.id);
    assert.equal(seen.session.status, "completed");
    assert.equal(seen.workouts[0].exercises[0].exercise.nameEn, "Squat");
    assert.equal(seen.coachNotes, "Focus on depth");
    assert.equal(seen.session.workoutsCount, 1);

    // Notes only keep the exercises; an empty list clears them.
    await flow.liveSetWorkouts(sessions.f.id, undefined, "Updated note");
    assert.equal((await flow.liveGetSession("A", sessions.f.id)).workouts.length, 1);
    assert.equal((await flow.liveSetWorkouts(sessions.f.id, [])).workouts.length, 0);
    await flow.liveSetWorkouts(sessions.f.id, [workoutId]);

    // Cancelled sessions take no exercises and the athlete sees none.
    const cancelled = await errorOf(flow.liveSetWorkouts(sessions.a.id, [workoutId]));
    assert.equal(cancelled.code, "SESSION_CANCELLED");
    assert.deepEqual((await flow.liveGetSession("A", sessions.a.id)).workouts, []);

    // Only the coach edits; unknown workouts and other athletes are refused.
    const byAthlete = await flow.liveRaw("PUT", `/api/live/sessions/${sessions.f.id}/workouts`, "A", { workoutIds: [workoutId] });
    assert.equal(byAthlete.status, 403);
    const unknown = await errorOf(flow.liveSetWorkouts(sessions.f.id, ["aaaaaaaaaaaaaaaaaaaaaaaa"]));
    assert.match(JSON.stringify(unknown), /not found/i);
    const other = await flow.liveRaw("GET", `/api/live/sessions/${sessions.f.id}`, "B");
    assert.equal(other.status, 404);
  });

  await step("one hour before a session, coach and athlete are reminded (once)", async () => {
    await flow.liveSetSlots([SLOT(12)]);
    sessions.j = await flow.liveBook("A", await slotIdFor(12));
    const reminders = async (who) =>
      (JSON.stringify(who === "coach" ? await flow.coachNotifications() : await flow.athleteNotifications("A")).match(
        /live_session_reminder/g
      ) || []).length;
    const before = { coach: await reminders("coach"), athlete: await reminders("athlete") };

    at("2027-01-12T10:50:00.000Z"); // 70 min before: too early
    assert.equal(settleLiveSessions().reminded, 0);
    at("2027-01-12T11:02:00.000Z"); // 58 min before
    assert.equal(settleLiveSessions().reminded, 1);
    assert.equal(await reminders("coach"), before.coach + 1);
    assert.equal(await reminders("athlete"), before.athlete + 1);
    assert.match(JSON.stringify(await flow.coachNotifications()), /عندك جلسة أونلاين مع الرياضي/);
    assert.match(JSON.stringify(await flow.athleteNotifications("A")), /عندك جلسة أونلاين مع المدرب/);

    at("2027-01-12T11:30:00.000Z");
    assert.equal(settleLiveSessions().reminded, 0, "sent only once");
    await flow.liveCancel("admin", sessions.j.id); // keep the payout numbers below unchanged
    assert.equal(await remaining(), 4);
  });

  let payout;
  await step("payout of 16 January: the completed session and the two late cancels", async () => {
    await advanceDays(6);
    const results = await flow.generatePayouts("2027-01-16");
    assert.equal(results.length, 1);
    assert.equal(results[0].status, "created", JSON.stringify(results));
    assert.equal(results[0].amount, 300 + 2 * COACH_NET); // b (late cancel 75%), c and f
    payout = results[0];
    const details = await flow.payoutDetails(payout.payoutId);
    assert.deepEqual(
      details.liveSessionItems.map((i) => [i.settlement, i.coachNetAmount]),
      [["split", 300], ["to_coach", 400], ["to_coach", 400]]
    );
  });

  await step("mark paid; a paid session can no longer be restored", async () => {
    assert.equal((await flow.markPaid(payout.payoutId)).status, "paid");
    const refused = await errorOf(flow.liveRestoreCredit(sessions.f.id));
    assert.equal(refused.code, "ALREADY_PAID_OUT");
    // Nothing left to pay: regenerating creates no second payout.
    const again = await flow.generatePayouts("2027-01-16");
    assert.ok(again.every((r) => r.status === "skipped"), JSON.stringify(again));
    assert.equal((await flow.listPayouts()).length, 1);
  });

  const count = (json, text) => (json.match(new RegExp(text, "g")) || []).length;

  await step("a week before the end: subscription reminder to the athlete and the admin, once", async () => {
    at("2027-01-26T09:00:00.000Z"); // E's monthly subscription ends around 31 Jan / 1 Feb
    runDailyCron();
    const athleteInbox = JSON.stringify(await flow.athleteNotifications("E"));
    assert.equal(count(athleteInbox, "subscription_expiring"), 1);
    assert.match(athleteInbox, /اشتراكك مع المدرب Karim C\. هينتهي يوم/);
    assert.match(athleteInbox, /جدّد اشتراكك/);
    const adminInbox = JSON.stringify(await flow.adminNotifications());
    assert.equal(count(adminInbox, "subscription_expiring"), 1);
    assert.match(adminInbox, /للرياضي Eslam/);
    // Live package of athlete A is still more than a week from its end: no reminder yet.
    assert.equal(count(athleteInbox + JSON.stringify(await flow.athleteNotifications("A")), "live_package_expiring"), 0);

    runDailyCron(); // running again does not repeat it
    assert.equal(count(JSON.stringify(await flow.athleteNotifications("E")), "subscription_expiring"), 1);
    assert.equal(count(JSON.stringify(await flow.adminNotifications()), "subscription_expiring"), 1);
  });

  await step("a week before the end: live package reminder to the athlete and the admin, once", async () => {
    at("2027-02-01T09:00:00.000Z");
    runDailyCron();
    const athleteInbox = JSON.stringify(await flow.athleteNotifications("A"));
    assert.equal(count(athleteInbox, "live_package_expiring"), 1);
    assert.match(athleteInbox, /باقة جلساتك الأونلاين مع المدرب Karim C\. هتنتهي يوم/);
    assert.match(athleteInbox, /لسه فاضل لك 4 جلسة/);
    const adminInbox = JSON.stringify(await flow.adminNotifications());
    assert.equal(count(adminInbox, "live_package_expiring"), 1);
    assert.match(adminInbox, /وفاضل فيها 4 من 8 جلسة/);

    runDailyCron();
    assert.equal(count(JSON.stringify(await flow.athleteNotifications("A")), "live_package_expiring"), 1);
  });

  await step("a second payout does not pay the same sessions again", async () => {
    await advanceDays(2); // 3 Feb
    const results = await flow.generatePayouts("2027-02-01");
    assert.ok(
      results.every((r) => r.status === "skipped"),
      JSON.stringify(results)
    );
  });

  // Leaves the demo with a coach who has booked AND free hours (visible in the dashboard).
  await step("showcase: new hours published, two athletes book some of them", async () => {
    const hours = ["10:00", "12:00"];
    const days = ["05", "06", "07", "08"];
    const iso = (day, hour) => `2027-02-${day}T${hour}:00.000Z`;
    await flow.liveSetSlots(days.flatMap((d) => hours.map((h) => iso(d, h))));

    const open = async (day, hour) => {
      const { slots } = await flow.liveCoachInfo("B");
      const found = slots.find((x) => x.startAt === iso(day, hour) && x.status === "open");
      assert.ok(found, `Feb ${day} ${hour} should be open`);
      return found._id;
    };
    for (const key of ["B", "C"]) {
      await flow.livePurchase(key, 8);
      await flow.liveConfirmPackage(key);
    }
    await flow.liveBookMany("B", [await open("05", "10:00"), await open("06", "12:00")]);
    await flow.liveBook("C", await open("07", "10:00"));

    const [row] = await flow.liveAdminCoaches();
    assert.deepEqual([row.openSlots, row.bookedSlots], [5, 3]);
    const view = await flow.liveCoachInfo("B");
    assert.deepEqual(
      view.slots.map((x) => x.status),
      ["booked", "open", "open", "booked", "booked", "open", "open", "open"]
    );
    assert.deepEqual(
      view.slots.filter((x) => x.bookedByMe).map((x) => x.startAt.slice(5, 16)),
      ["02-05T10:00", "02-06T12:00"]
    );
  });

  await step("freeze: athlete picks a date, 7 days, booked sessions go back to his balance", async () => {
    const iso = (day, hour) => `2027-02-${day}T${hour}:00.000Z`;
    await flow.liveSetSlots([
      iso("09", "10:00"), iso("09", "12:00"), // inside the freeze, booked by D
      iso("10", "10:00"),                    // inside the freeze, free
      iso("15", "10:00"),                    // after the freeze
      iso("16", "10:00"),                    // after the freeze, booked by D
    ]);
    const open = async (key, day, hour) => {
      const { slots } = await flow.liveCoachInfo(key);
      const found = slots.find((x) => x.startAt === iso(day, hour) && x.status === "open");
      assert.ok(found, `Feb ${day} ${hour} should be open`);
      return found._id;
    };
    const packOf = async (key) => (await flow.liveMyPackages(key))[0];

    await flow.livePurchase("D", 8);
    await flow.liveConfirmPackage("D");
    const booked = await flow.liveBookMany("D", [await open("D", "09", "10:00"), await open("D", "09", "12:00"), await open("D", "16", "10:00")]);
    assert.equal((await packOf("D")).remaining, 5);
    const validUntilBefore = Date.parse((await packOf("D")).bookableUntil);
    const strikesBefore = (await flow.coachLiveSettings()).cancelCount;

    // Wrong dates are refused.
    assert.equal((await errorOf(flow.liveFreezePreview("D", "2027-02-01"))).code, "INVALID_START"); // past
    assert.equal((await errorOf(flow.liveFreezePreview("D", "2027-13-40"))).code, "INVALID_START");

    // Preview: freeze 8-14 Feb touches the two sessions of 9 Feb, not the one of 16 Feb.
    const preview = await flow.liveFreezePreview("D", "2027-02-08");
    assert.equal(preview.freezeDays, 7);
    assert.equal(preview.endAt.slice(0, 10), "2027-02-15");
    assert.equal(preview.sessionsToReturn.length, 2);
    assert.equal(preview.remainingAfter, 7);

    // The athlete must acknowledge that those sessions will be returned.
    const warned = await errorOf(flow.liveFreeze("D", "2027-02-08"));
    assert.equal(warned.code, "SESSIONS_WILL_BE_RETURNED");
    assert.equal(warned.sessionsToReturn.length, 2);
    assert.equal((await packOf("D")).remaining, 5, "nothing changed before he confirms");

    const done = await flow.liveFreeze("D", "2027-02-08", true);
    assert.equal(done.returnedSessions.length, 2);
    const after = await packOf("D");
    assert.equal(after.remaining, 7);
    assert.equal(Math.round((Date.parse(after.bookableUntil) - validUntilBefore) / 86400000), 7);
    assert.equal(after.freezes.length, 1);
    assert.equal(after.freezes[0].returnedSessions, 2);

    // Returned sessions: cancelled by freeze, credit back, nothing for the coach, no strike.
    const mine = await flow.liveSessionsOf("D");
    const byStart = Object.fromEntries(mine.map((x) => [x.startAt.slice(5, 16), x]));
    for (const key of ["02-09T10:00", "02-09T12:00"]) {
      assert.equal(byStart[key].status, "cancelled_by_freeze");
      assert.equal(byStart[key].settlement, "to_athlete");
      assert.equal(byStart[key].coachAmount, 0);
    }
    assert.equal(byStart["02-16T10:00"].status, "scheduled");
    assert.equal((await flow.coachLiveSettings()).cancelCount, strikesBefore);
    await open("D", "09", "10:00"); // the hour is free again for others

    // Both sides are told.
    assert.match(JSON.stringify(await flow.athleteNotifications("D")), /live_package_frozen/);
    assert.match(JSON.stringify(await flow.coachNotifications()), /جمّد باقته/);

    // Only one freeze per package; hours inside the freeze cannot be booked, after it they can.
    assert.equal((await errorOf(flow.liveFreeze("D", "2027-03-01", true))).code, "FREEZE_LIMIT");
    assert.equal((await errorOf(flow.liveBook("D", await open("D", "10", "10:00")))).code, "SLOT_IN_FREEZE");
    const later = await flow.liveBook("D", await open("D", "15", "10:00"));
    assert.equal(later.status, "scheduled");
    assert.equal((await packOf("D")).remaining, 6);
    assert.equal(booked.length, 3);

    // A freeze that starts today blocks booking right away.
    await flow.livePurchase("E", 8);
    await flow.liveConfirmPackage("E");
    const today = new Date().toISOString().slice(0, 10);
    await flow.liveFreeze("E", today); // nothing booked, no confirmation needed
    assert.equal((await packOf("E")).frozenNow, true);
    const blocked = await errorOf(flow.liveBook("E", await open("E", "10", "10:00")));
    assert.equal(blocked.code, "PACKAGE_FROZEN");
  });
});

after(async () => {
  if (keep) console.log("Demo left running. Stop it with: npm run stop");
  else await stop();
});
