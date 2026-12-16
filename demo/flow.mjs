// Every step of the cycle, as calls to the real HTTP API of the demo copy.
import fs from "node:fs";
import { API_URL, DEMO_PASSWORD, STATE_FILE, readDashboardSettings, readJson } from "./config.mjs";

export const state = () => {
  const value = readJson(STATE_FILE, null);
  if (!value) throw new Error("Demo is not seeded: run demo_reset first.");
  return value;
};
const save = (patch) => fs.writeFileSync(STATE_FILE, JSON.stringify({ ...state(), ...patch }, null, 2));

const call = async (method, route, { token, body, form } = {}) => {
  const response = await fetch(`${API_URL}${route}`, {
    method,
    headers: {
      "X-Api-Key": readDashboardSettings().clientApiKey,
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(body && { "Content-Type": "application/json" }),
    },
    body: form ?? (body && JSON.stringify(body)),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, data };
};

/** Same as call(), but a non-2xx answer (or {status:"error"}) is an error. */
const ok = async (method, route, options) => {
  const result = await call(method, route, options);
  if (result.status >= 300 || result.data?.status === "error") {
    throw Object.assign(new Error(`${method} ${route} → ${result.status} ${JSON.stringify(result.data)}`), result);
  }
  return result.data;
};

const tokenFor = async (email) => {
  const cached = state().tokens[email];
  if (cached) return cached;
  const data = await ok("POST", "/api/login", { body: { email, password: DEMO_PASSWORD } });
  save({ tokens: { ...state().tokens, [email]: data.token } });
  return data.token;
};
const asAdmin = () => tokenFor(state().admin.email);
const asCoach = () => tokenFor(state().coach.email);
const athlete = (key) => {
  const found = state().athletes[key];
  if (!found) throw new Error(`Unknown athlete "${key}" (use A, B, C, D or E)`);
  return found;
};
const subscriptionId = (key) => {
  const id = state().subscriptions[key];
  if (!id) throw new Error(`Athlete ${key} has not subscribed yet`);
  return id;
};

// 1x1 PNG standing in for the transfer receipt (stored inside the demo copy only).
const RECEIPT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWuAEwAAAABJRU5ErkJggg==",
  "base64"
);

export const subscribe = async (key, plan = "monthly") => {
  const form = new FormData();
  form.set("subscriptionPlan", plan);
  form.set("paymentMethod", "instapay");
  form.set("paymentImage", new Blob([RECEIPT], { type: "image/png" }), "receipt.png");
  const data = await ok("POST", `/api/athlete/subscribe/${state().coach.id}`, {
    token: await tokenFor(athlete(key).email),
    form,
  });
  save({ subscriptions: { ...state().subscriptions, [key]: data.subscription.id } });
  return data.subscription;
};

export const confirmPayment = async (key, status = "active") => {
  const data = await ok("PUT", `/api/admin/coaches/subscription/confirm/${subscriptionId(key)}`, {
    token: await asAdmin(),
    body: { status },
  });
  const { subscriptionPlan, startDate, endDate, paymentStatus } = data.data;
  return { athlete: key, status: data.data.status, paymentStatus, subscriptionPlan, startDate, endDate };
};

export const createWorkout = async (name = "Demo leg day") => {
  const data = await ok("POST", "/api/workout", {
    token: await asCoach(),
    body: {
      name,
      description: "Demo workout",
      sets: [{ exerciseId: state().exerciseId, order: 1, durationType: "reps", sets: 4, reps: 10, rest: 90, weight: 40 }],
    },
  });
  save({ workoutId: data.data.workout._id });
  return { workoutId: data.data.workout._id, name };
};

export const calendar = async (key) => {
  const data = await ok("GET", `/api/coaches/athletes/${athlete(key).id}/calendar`, { token: await asCoach() });
  return data.data;
};

const day = (value) => String(value).slice(0, 10);
export const calendarSummary = async (key) => {
  const value = await calendar(key);
  return {
    athlete: key,
    weeks: value.weeks.map((week) => ({
      week: week.weekNumber,
      from: day(week.startDate),
      to: day(week.endDate),
      open: week.isOpen,
      days: week.trainingDays.map(
        (d) => `day ${d.dayNumber} (${day(d.date)}): ${d.completedAt ? "completed" : d.isAssigned ? "assigned" : "empty"}`
      ),
    })),
  };
};

/** Assigns one day, or every day of the week when `days` is omitted. */
export const assign = async (key, weekNumber, days) => {
  if (!state().workoutId) await createWorkout();
  const value = await calendar(key);
  const week = value.weeks.find((w) => w.weekNumber === weekNumber);
  const targets = days?.length ? days : (week?.trainingDays.map((d) => d.dayNumber) ?? [1]);
  const token = await asCoach();
  for (const dayNumber of targets) {
    await ok("POST", "/api/coaches/calendar/assign-workout", {
      token,
      body: { calendarId: value.calendarId, weekNumber, dayNumber, workoutId: state().workoutId },
    });
  }
  return { athlete: key, week: weekNumber, assignedDays: targets };
};

export const completeWorkout = async (key, weekNumber, dayNumber, notes = "Done") => {
  const value = await calendar(key);
  await ok("PUT", "/api/athlete/complete-workout", {
    token: await tokenFor(athlete(key).email),
    body: { calendarId: value.calendarId, weekNumber, dayNumber, workoutId: state().workoutId, notes },
  });
  return { athlete: key, week: weekNumber, day: dayNumber, completed: true };
};

/** The coach sends a chat message today (demo date): that is what counts as a follow-up day. */
export const followUp = async (key, text = "عامل ايه في التمرين النهارده؟") => {
  const token = await asCoach();
  const { conversation } = await ok("POST", "/api/chat/conversations", { token, body: { athleteId: athlete(key).id } });
  await ok("POST", `/api/chat/conversations/${conversation.id ?? conversation._id}/messages`, { token, body: { text } });
  return { athlete: key, followedUpOn: new Date().toISOString().slice(0, 10) };
};

export const paymentHistory = async () =>
  (await ok("GET", "/api/coaches/earnings/history", { token: await asCoach() })).data;

export const payoutMonths = async () =>
  (await ok("GET", "/api/admin/payouts/batches/months", { token: await asAdmin() })).data.months;

export const coachEarnings = async () => {
  const token = await asCoach();
  return {
    dashboard: (await ok("GET", "/api/coaches/earnings", { token })).data,
    nextPayoutDetails: (await ok("GET", "/api/coaches/earnings/next-payout-details", { token })).data,
  };
};

export const upcomingPayouts = async () =>
  (await ok("GET", "/api/admin/payouts/upcoming?includeZero=true", { token: await asAdmin() })).data;

export const generatePayouts = async (scheduledDate) =>
  (await ok("POST", "/api/admin/payouts/generate", { token: await asAdmin(), body: scheduledDate ? { scheduledDate } : {} })).data;

export const listPayouts = async () => (await ok("GET", "/api/admin/payouts?limit=50", { token: await asAdmin() })).data;

// Line-item money comes back as MongoDB Decimal128 JSON ({ $numberDecimal }).
const plain = (value) =>
  JSON.parse(JSON.stringify(value), (_, v) => (v?.$numberDecimal !== undefined ? Number(v.$numberDecimal) : v));

export const payoutDetails = async (payoutId) =>
  plain((await ok("GET", `/api/admin/payouts/${payoutId}`, { token: await asAdmin() })).data);

export const markPaid = async (payoutId, paymentReference = "DEMO-REF") =>
  (await ok("PATCH", `/api/admin/payouts/${payoutId}/mark-paid`, { token: await asAdmin(), body: { paymentReference } })).data;

export const withheld = async () => {
  const result = await ok("GET", "/api/admin/payouts/withheld?limit=100", { token: await asAdmin() });
  return { summary: result.summary, items: result.data };
};

export const stopPreview = async (key, stopDate) =>
  (await ok("GET", `/api/admin/subscriptions/${subscriptionId(key)}/stop-preview?stopDate=${stopDate}`, { token: await asAdmin() })).data;

export const stopSubscription = async (key, stopDate, reason) =>
  (await ok("POST", `/api/admin/subscriptions/${subscriptionId(key)}/stop`, { token: await asAdmin(), body: { stopDate, reason } })).data;

export const freeze = async (key, freezeStart, freezeEnd) =>
  (await ok("POST", `/api/admin/subscriptions/${subscriptionId(key)}/freeze`, { token: await asAdmin(), body: { freezeStart, freezeEnd } })).data;

export const stopped = async () => ok("GET", "/api/admin/subscriptions/stopped?limit=100", { token: await asAdmin() });

export const financeSummary = async () =>
  (await ok("GET", "/api/admin/payments/finance-summary", { token: await asAdmin() })).data;

export const adminPayments = async () =>
  (await ok("GET", "/api/admin/subscriptions/payments?limit=50", { token: await asAdmin() })).data;

export const coachNotifications = async () => ok("GET", "/api/notifications?limit=50", { token: await asCoach() });

/** Raw answers of the app endpoints that list ended subscriptions. */
export const appExpiredViews = async (key) => [
  await ok("GET", "/api/coaches/my-athletes/expired", { token: await asCoach() }),
  await ok("GET", `/api/coaches/athletes/${athlete(key).id}/expired-calendar`, { token: await asCoach() }),
  await ok("GET", "/api/athlete/expired-workouts", { token: await tokenFor(athlete(key).email) }),
];

export const markTransferred = async (type, key, weekIndex, reference = "DEMO-TRANSFER") =>
  (await ok("POST", "/api/admin/athlete-transfers", {
    token: await asAdmin(),
    body: { type, subscriptionId: subscriptionId(key), weekIndex, reference },
  })).data;

/** Compact table of payout line items. */
export const lineItemRows = (lineItems) =>
  lineItems.map((item) => ({
    athlete: item.athleteName,
    week: item.weekIndex,
    range: `${day(item.billingWeekStart)} → ${day(item.billingWeekEnd)}`,
    assigned: `${item.assignedDaysCount}/${item.requiredDaysCount}`,
    followUp: item.followUpDaysCount,
    pct: item.isEligible ? item.payoutPercentage : 0,
    paid: item.isEligible ? item.allocatedAmount : 0,
    reason: item.ineligibleReason ?? "",
  }));

/* ---------------------------- live (video) sessions ---------------------------- */

const live = () => state().live || {};
const saveLive = (patch) => save({ live: { ...live(), ...patch } });
const asParty = (who) => (who === "coach" ? asCoach() : who === "admin" ? asAdmin() : tokenFor(athlete(who).email));

export const liveEnableCoach = async (price = 400) =>
  ok("PUT", "/api/live/coach/settings", {
    token: await asCoach(),
    body: { liveHourlyPriceEgp: price, acceptNotes: true, liveSessionsEnabled: true },
  });

export const liveSetSlots = async (slots) =>
  ok("PUT", "/api/live/coach/availability", { token: await asCoach(), body: { slots } });

export const liveCoachInfo = async (key) =>
  ok("GET", `/api/live/coaches/${state().coach.id}`, { token: await tokenFor(athlete(key).email) });

export const livePurchase = async (key, sessions = 8) => {
  const form = new FormData();
  form.set("sessions", String(sessions));
  form.set("paymentMethod", "instapay");
  form.set("paymentImage", new Blob([RECEIPT], { type: "image/png" }), "receipt.png");
  const data = await ok("POST", `/api/live/packages/${state().coach.id}`, {
    token: await tokenFor(athlete(key).email),
    form,
  });
  saveLive({ packages: { ...(live().packages || {}), [key]: data.package.id } });
  return data.package;
};

export const liveConfirmPackage = async (key, status = "active") =>
  (await ok("PUT", `/api/admin/live/packages/${live().packages[key]}/confirm`, {
    token: await asAdmin(),
    body: { status },
  })).package;

export const liveMyPackages = async (key) =>
  (await ok("GET", "/api/live/my-packages", { token: await tokenFor(athlete(key).email) })).packages;

export const liveBook = async (key, slotId) =>
  (await ok("POST", "/api/live/sessions", {
    token: await tokenFor(athlete(key).email),
    body: { packageId: live().packages[key], slotId },
  })).session;

/** who: "coach" | "admin" | athlete key */
export const liveCancel = async (who, sessionId) =>
  ok("POST", `/api/${who === "admin" ? "admin/live" : "live"}/sessions/${sessionId}/cancel`, {
    token: await asParty(who),
    body: {},
  });

export const liveJoin = async (who, sessionId) =>
  ok("POST", `/api/live/sessions/${sessionId}/join`, { token: await asParty(who) });

export const liveLeave = async (who, sessionId) =>
  ok("POST", `/api/live/sessions/${sessionId}/leave`, { token: await asParty(who) });

export const liveCaptureAttempt = async (who, sessionId, type = "screenshot") =>
  ok("POST", `/api/live/sessions/${sessionId}/capture-attempt`, { token: await asParty(who), body: { type } });

export const liveSessionsOf = async (who) =>
  (await ok("GET", "/api/live/sessions", { token: await asParty(who) })).sessions;

export const liveAdminSessions = async () =>
  (await ok("GET", "/api/admin/live/sessions", { token: await asAdmin() })).sessions;

export const liveRestoreCredit = async (sessionId) =>
  ok("POST", `/api/admin/live/sessions/${sessionId}/restore-credit`, { token: await asAdmin() });

/** Raw call, to assert on error answers (status + body). */
export const liveRaw = async (method, route, who, body) =>
  call(method, route, { token: await asParty(who), body });

export const athleteProfile = async (key) =>
  (await ok("GET", "/api/athlete/my-profile", { token: await tokenFor(athlete(key).email) })).data;

export const coachLiveSettings = async () =>
  ok("GET", "/api/live/coach/settings", { token: await asCoach() });

export const liveSetWorkouts = async (sessionId, workoutIds, coachNotes) =>
  ok("PUT", `/api/live/sessions/${sessionId}/workouts`, { token: await asCoach(), body: { workoutIds, coachNotes } });

export const liveGetSession = async (who, sessionId) =>
  ok("GET", `/api/live/sessions/${sessionId}`, { token: await asParty(who) });

export const liveWorkoutId = () => state().workoutId;

/** Book several slots in one request (all or nothing). */
export const liveBookMany = async (key, slotIds) =>
  (await ok("POST", "/api/live/sessions", {
    token: await tokenFor(athlete(key).email),
    body: { packageId: live().packages[key], slotIds },
  })).sessions;

export const athleteNotifications = async (key) =>
  ok("GET", "/api/notifications?limit=100", { token: await tokenFor(athlete(key).email) });

export const liveAdminCoaches = async () =>
  (await ok("GET", "/api/admin/live/coaches", { token: await asAdmin() })).coaches;

export const liveAdminCoachSlots = async () =>
  (await ok("GET", `/api/admin/live/coaches/${state().coach.id}/availability`, { token: await asAdmin() })).slots;

export const liveFreezePreview = async (key, startDate) =>
  ok("GET", `/api/live/packages/${live().packages[key]}/freeze-preview?startDate=${startDate}`, {
    token: await tokenFor(athlete(key).email),
  });

export const liveFreeze = async (key, startDate, acknowledgeSessions) =>
  ok("POST", `/api/live/packages/${live().packages[key]}/freeze`, {
    token: await tokenFor(athlete(key).email),
    body: { startDate, acknowledgeSessions },
  });

/** Public coach search. `live` = only coaches who offer live sessions. */
export const searchCoaches = async ({ live = false } = {}) =>
  (await ok("GET", `/api/coaches${live ? "?liveSessionsEnabled=true" : ""}`, {})).coaches;

export const adminNotifications = async () =>
  ok("GET", "/api/notifications?limit=100", { token: await asAdmin() });
