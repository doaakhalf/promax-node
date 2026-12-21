import User from "../Models/User.js";
import Role from "../Models/Role.js";
import Subscription from "../Models/Subscription.js";
import Notification from "../Models/Notification.js";
import NotificationService from "./NotificationService.js";

/**
 * Daily motivational pushes for athletes who are not training with a coach yet.
 *
 * Segments
 *  - no_subscription: active athlete with no active/pending subscription
 *    (never subscribed, or the plan ended). Goal: subscribe.
 *  - not_onboarded: installed the app and signed up but did not finish the
 *    profile (status "incomplete"). Goal: finish setup and start.
 *
 * Timing: the cron runs every hour. Each athlete gets at most one nudge a day,
 * and the hour changes from day to day (today 10:00, tomorrow 17:00 ...),
 * picked from SLOT_HOURS in Cairo time. A message is never repeated on
 * consecutive days: the text also rotates with the day number.
 */
export const NUDGE_TYPE = "engagement_nudge";
export const TIME_ZONE = "Africa/Cairo";
// Waking hours only (Cairo).
export const SLOT_HOURS = [9, 12, 15, 18, 20, 21];

const DAY_MS = 24 * 60 * 60 * 1000;

export const MESSAGES = {
  no_subscription: [
    { title: "مدربك مستنيك 💪", message: "اختار مدرب النهارده وابدأ خطة تمرين متفصلة على هدفك." },
    { title: "أول خطوة هي الأصعب", message: "اشترك مع مدرب وخلّي أول تمرين ليك يبدأ النهارده." },
    { title: "جسمك هيشكرك", message: "٣٠ دقيقة تمرين النهارده تفرق. شوف المدربين المتاحين وابدأ." },
    { title: "عايز نتيجة حقيقية؟", message: "مع مدرب شخصي هتلاقي خطة تمارين وتغذية ومتابعة مستمرة." },
    { title: "كفاية تأجيل 🔥", message: "النهارده أحسن يوم تبدأ فيه. اختار مدربك واشترك." },
    { title: "خطة تمرين على مقاسك", message: "المدربين جاهزين يصمموا لك برنامج يناسب مستواك ووقتك." },
    { title: "التزامك بيبدأ بقرار", message: "اشترك دلوقتي وابدأ رحلتك مع مدرب بيتابعك خطوة بخطوة." },
    { title: "مش لوحدك في الرحلة", message: "مدربك هيتابعك ويعدّل خطتك أول بأول لحد ما توصل لهدفك." },
    { title: "إحنا معاك خطوة بخطوة 🤝", message: "من أول تمرين لحد هدفك، مدربك وفريقنا جنبك وبنتابعك أول بأول." },
    { title: "متقلقش، هنبدأ سوا", message: "لو أول مرة تتمرن مع مدرب، هنوجّهك ونطمّنك في كل خطوة." },
    { title: "بنتابع تقدمك وبنفرح بيه", message: "كل تمرين بتخلصه بيتسجل ومدربك بيشوفه ويشجعك. ابدأ وإحنا معاك." },
    { title: "مفيش سؤال صغير", message: "اسأل مدربك في أي وقت عن التمرين أو الأكل، وهتلاقي حد يرد عليك ويساعدك." },
    { title: "إنت في إيد أمينة ✨", message: "مدربينا متخصصين وبيتابعوا كل رياضي بنفسهم. ابدأ وإحنا معاك." },
    { title: "نفسك طويل وإحنا جنبك", message: "النتيجة بتيجي بالاستمرار، وفريقنا ومدربك هيفضلوا يشجعوك لحد ما توصل." },
    { title: "تمرين النهارده مستنيك 🏃", message: "اشترك مع مدرب وخد أول تمرين متجهّز لك جاهز في التطبيق." },
    { title: "غيّر شكلك وصحتك", message: "آلاف الرياضيين بدأوا بخطوة زيك. اختار مدربك وابدأ دلوقتي." },
    { title: "خطة تغذية وتمرين في مكان واحد", message: "مدربك هيحدد لك التمارين والأكل المناسب لهدفك." },
    { title: "متستناش الدافع.. ابدأ", message: "الدافع بييجي بعد أول تمرين. اشترك مع مدرب وابدأ النهارده." },
    { title: "استثمر في صحتك 💚", message: "اشتراك واحد مع مدرب ممكن يغيّر روتينك كله. جرّب وشوف الفرق." },
    { title: "هدفك أقرب مما تتخيل", message: "مع خطة واضحة ومتابعة يومية، النتيجة بتبان أسرع. اختار مدربك." },
    { title: "مدربينا مستنيين رسالتك", message: "ابعت لمدرب واسأله عن خطتك قبل ما تشترك." },
  ],
  not_onboarded: [
    { title: "كمّل بياناتك وابدأ 🏋️", message: "فاضل خطوات بسيطة وتكمّل ملفك عشان تختار مدربك." },
    { title: "حسابك قرّب يجهز", message: "كمّل بياناتك الأساسية عشان نرشح لك المدرب المناسب." },
    { title: "نزّلت التطبيق، فاضل الأهم!", message: "كمّل ملفك واختار مدربك وابدأ أول تمرين." },
    { title: "دقيقتين بس ⏱️", message: "كمّل تسجيلك دلوقتي وابدأ رحلة لياقتك مع مدرب متخصص." },
    { title: "هدفك مستنيك", message: "حدد هدفك وكمّل بياناتك، وإحنا هنوصلك بالمدرب المناسب." },
    { title: "ابدأ النهارده مش بكرة", message: "كمّل ملفك الشخصي وشوف المدربين المتاحين." },
    { title: "في مدربين مستنيينك", message: "خلّص تسجيلك وتصفّح المدربين واشترك في الخطة اللي تناسبك." },
    { title: "خطوة واحدة وتبدأ", message: "بياناتك ناقصة شوية. كمّلها وابدأ تمرينك مع مدرب." },
    { title: "إحنا معاك من أول خطوة 🤝", message: "كمّل بياناتك وإحنا هنساعدك تلاقي المدرب المناسب ونتابعك بعدها." },
    { title: "متقلقش، مفيش حاجة صعبة", message: "التسجيل بسيط وإحنا جنبك. لو احتجت مساعدة، فريقنا موجود." },
    { title: "بنستناك ونهتم بيك", message: "رحلتك بتهمنا. كمّل ملفك وهتلاقي مدرب يتابعك ويشجعك لحد هدفك." },
    { title: "أي استفسار؟ إحنا هنا", message: "كمّل تسجيلك وابدأ، ولو واجهت أي حاجة تواصل مع الدعم وهنساعدك." },
    { title: "إنت مش لوحدك ✨", message: "فريقنا ومدربينا جاهزين يدعموك. كمّل بياناتك وابدأ بثقة." },
    { title: "هتاخد وقتك ونفضل معاك", message: "ابدأ بخطواتك وإحنا هنتابعك ونشجعك في كل مرحلة." },
    { title: "جهّز ملفك في دقيقتين", message: "الوزن والطول والهدف بس، وبعدها اختار مدربك." },
    { title: "عشان نرشح لك الأنسب", message: "كمّل بياناتك عشان تلاقي المدرب والخطة اللي تناسب مستواك." },
    { title: "التطبيق جاهز.. وإنت؟", message: "كمّل تسجيلك وابدأ أول خطوة في رحلة لياقتك." },
    { title: "متسيبش حسابك نص نص", message: "كمّل ملفك وافتح كل مميزات التطبيق: مدربين وتمارين ومتابعة." },
    { title: "أهدافك محتاجة بداية 🎯", message: "كمّل بياناتك وحدد هدفك، وبعدها اختار المدرب اللي يوصلك له." },
    { title: "فاضل القليل", message: "حسابك شبه جاهز. كمّل التسجيل وابدأ تمرن مع مدرب متخصص." },
    { title: "ابدأ رحلتك النهارده", message: "كمّل بياناتك وتصفّح المدربين، ممكن تلاقي مدربك المناسب في دقايق." },
    { title: "لياقتك تستاهل 💪", message: "خلّص تسجيلك دلوقتي وابدأ تتمرن بخطة متفصلة عليك." },
    { title: "بياناتك بتفرق", message: "كل ما ملفك يكون أكمل، المدرب يقدر يعمل لك خطة أدق. كمّله دلوقتي." },
  ],
};

const SEGMENT_NAV = {
  no_subscription: "coaches_list",
  not_onboarded: "complete_profile",
};

// Stable per-user number (0..n) so people do not all land on the same hour.
const hashId = (id) => {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h;
};

/** Days since epoch in Cairo time. */
export const cairoDayNumber = (now) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now); // YYYY-MM-DD
  return Math.floor(Date.parse(`${parts}T00:00:00Z`) / DAY_MS);
};

export const cairoHour = (now) =>
  Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", hour12: false }).format(now)
  ) % 24;

/** The hour (Cairo) at which this user gets today's nudge. Changes every day. */
export const slotHourFor = (userId, dayNumber) =>
  SLOT_HOURS[(hashId(userId) + dayNumber) % SLOT_HOURS.length];

export const messageFor = (segment, userId, dayNumber) => {
  const list = MESSAGES[segment];
  return list[(hashId(userId) + dayNumber) % list.length];
};

const loadSegmentUsers = async () => {
  const athleteRole = await Role.findOne({ name: "athlete" }).select("_id").lean();
  if (!athleteRole) return [];

  const users = await User.find({
    role_id: athleteRole._id,
    deletedAt: null,
    status: { $in: ["active", "incomplete"] },
    "fcmTokens.0": { $exists: true },
  })
    .select("_id status")
    .lean();
  if (!users.length) return [];

  const subscribed = new Set(
    (
      await Subscription.distinct("athleteId", {
        deletedAt: null,
        status: { $in: ["active", "pending"] },
        athleteId: { $in: users.map((u) => u._id) },
      })
    ).map(String)
  );

  return users
    .filter((u) => !subscribed.has(String(u._id)))
    .map((u) => ({
      id: u._id,
      segment: u.status === "incomplete" ? "not_onboarded" : "no_subscription",
    }));
};

export const sendEngagementNudges = async ({ now = new Date(), dryRun = false } = {}) => {
  const day = cairoDayNumber(now);
  const hour = cairoHour(now);

  const candidates = (await loadSegmentUsers()).filter((u) => slotHourFor(u.id, day) === hour);
  if (!candidates.length) {
    const summary = { hour, candidates: 0, sent: 0, skipped: 0, dryRun };
    console.log("[engagementNudges]", JSON.stringify(summary));
    return summary;
  }

  // At most one nudge per athlete per 20 hours, so a re-run never double-sends.
  const since = new Date(now.getTime() - 20 * 60 * 60 * 1000);
  const recent = new Set(
    (
      await Notification.distinct("recipientId", {
        type: NUDGE_TYPE,
        createdAt: { $gte: since },
        recipientId: { $in: candidates.map((u) => u.id) },
      })
    ).map(String)
  );
  const due = candidates.filter((u) => !recent.has(String(u.id)));

  let sent = 0;
  if (!dryRun) {
    for (const user of due) {
      const { title, message } = messageFor(user.segment, user.id, day);
      try {
        await NotificationService.sendNotification({
          recipientId: user.id,
          type: NUDGE_TYPE,
          title,
          message,
          data: { type: NUDGE_TYPE, segment: user.segment, screen: SEGMENT_NAV[user.segment] },
        });
        sent += 1;
      } catch (err) {
        console.error("[engagementNudges] send failed", String(user.id), err?.message);
      }
    }
  }

  const summary = {
    hour,
    candidates: candidates.length,
    sent,
    skipped: candidates.length - due.length,
    dryRun,
  };
  console.log("[engagementNudges]", JSON.stringify(summary));
  return summary;
};
