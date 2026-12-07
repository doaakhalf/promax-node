import Conversation from "../Models/Conversation.js";
import Message from "../Models/Message.js";
import { resetTime } from "./resetTime.js";
import { toMoney } from "./coachNetAmount.js";

const DEFAULT_BASE_PCT = 50;
// Subscriptions created before this date stay on the old payout rules.
const DEFAULT_RULE_START_DATE = "2026-12-02";

/**
 * Follow-up payout rule settings (env):
 * - FOLLOW_UP_RULE_START_DATE: subscriptions created on/after this date are subject
 *   to the rule (new subscriptions only). Empty or invalid = DEFAULT_RULE_START_DATE.
 * - FOLLOW_UP_BASE_PCT: share of the weekly rate paid once the week is fully
 *   assigned. The rest is paid in proportion to follow-up days. Default 50.
 */
export const getFollowUpRuleConfig = () => {
  const envDate = process.env.FOLLOW_UP_RULE_START_DATE
    ? new Date(process.env.FOLLOW_UP_RULE_START_DATE)
    : null;
  const startDate =
    envDate && !Number.isNaN(envDate.getTime()) ? envDate : new Date(DEFAULT_RULE_START_DATE);

  const rawPct = parseFloat(process.env.FOLLOW_UP_BASE_PCT);
  const basePct =
    Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100 ? rawPct : DEFAULT_BASE_PCT;

  return {
    startDate,
    basePct,
  };
};

/** Only subscriptions created on/after the rule start date follow the rule. */
export const isFollowUpRuleApplied = (subscription, config = getFollowUpRuleConfig()) => {
  if (!config.startDate || !subscription?.createdAt) return false;
  const createdAt = new Date(subscription.createdAt);
  return !Number.isNaN(createdAt.getTime()) && createdAt >= config.startDate;
};

/**
 * Percentage of the weekly rate paid for a fully assigned week.
 * basePct + (100 - basePct) * min(followUpDays, required) / required
 */
export const getFollowUpPayoutPercentage = (
  followUpDays,
  requiredDays,
  basePct = getFollowUpRuleConfig().basePct
) => {
  if (!(requiredDays > 0)) return basePct;
  const ratio = Math.min(Math.max(followUpDays, 0), requiredDays) / requiredDays;
  return toMoney(basePct + (100 - basePct) * ratio);
};

export const countDaysInWindow = (dayKeys, startDate, endDate) => {
  if (!dayKeys?.size) return 0;
  const start = resetTime(startDate).getTime();
  const end = resetTime(endDate).getTime();
  let count = 0;
  for (const key of dayKeys) {
    if (key >= start && key <= end) count += 1;
  }
  return count;
};

export const followUpPairKey = (coachId, athleteId) => `${coachId}:${athleteId}`;

/**
 * Days (UTC) on which a coach sent at least one message to an athlete.
 * pairs: [{ coachId, athleteId }]. Returns Map<"coachId:athleteId", Set<dayStartMs>>.
 */
export const loadFollowUpDayKeysByPair = async (pairs, rangeStart, rangeEnd) => {
  const daysByPair = new Map();
  if (!pairs?.length || !rangeStart || !rangeEnd) return daysByPair;

  const wanted = new Set(pairs.map((p) => followUpPairKey(p.coachId, p.athleteId)));
  const coachIds = [...new Set(pairs.map((p) => p.coachId.toString()))];
  const athleteIds = [...new Set(pairs.map((p) => p.athleteId.toString()))];

  const conversations = (
    await Conversation.find({
      type: "coach_athlete",
      coachId: { $in: coachIds },
      athleteId: { $in: athleteIds },
    })
      .select("_id coachId athleteId")
      .lean()
  ).filter((c) => wanted.has(followUpPairKey(c.coachId, c.athleteId)));

  if (!conversations.length) return daysByPair;

  const pairByConversation = new Map(
    conversations.map((c) => [c._id.toString(), followUpPairKey(c.coachId, c.athleteId)])
  );

  const rangeEndExclusive = new Date(resetTime(rangeEnd));
  rangeEndExclusive.setUTCDate(rangeEndExclusive.getUTCDate() + 1);

  const groupedDays = await Message.aggregate([
    {
      $match: {
        conversationId: { $in: conversations.map((c) => c._id) },
        senderRole: "coach",
        createdAt: { $gte: resetTime(rangeStart), $lt: rangeEndExclusive },
      },
    },
    {
      $group: {
        _id: {
          conversationId: "$conversationId",
          day: {
            $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: "UTC" },
          },
        },
      },
    },
  ]);

  for (const row of groupedDays) {
    const pairKey = pairByConversation.get(row._id.conversationId.toString());
    if (!pairKey || !row._id.day) continue;
    const dayKey = resetTime(`${row._id.day}T00:00:00.000Z`).getTime();
    if (!daysByPair.has(pairKey)) daysByPair.set(pairKey, new Set());
    daysByPair.get(pairKey).add(dayKey);
  }

  return daysByPair;
};

/** One coach, many athletes. Returns Map<athleteId, Set<dayStartMs>>. */
export const loadFollowUpDayKeysByAthlete = async (
  coachId,
  athleteIds,
  rangeStart,
  rangeEnd
) => {
  const byPair = await loadFollowUpDayKeysByPair(
    athleteIds.map((athleteId) => ({ coachId, athleteId })),
    rangeStart,
    rangeEnd
  );
  const byAthlete = new Map();
  for (const athleteId of athleteIds) {
    const keys = byPair.get(followUpPairKey(coachId, athleteId));
    if (keys) byAthlete.set(athleteId.toString(), keys);
  }
  return byAthlete;
};
