import mongoose from "mongoose";
import Subscription from "../Models/Subscription.js";
import CoachPayout from "../Models/CoachPayout.js";
import User from "../Models/User.js";
import AthleteTransfer from "../Models/AthleteTransfer.js";
import { decimalToNumber, toMoney } from "../utils/coachNetAmount.js";
import { getWithheldTotals } from "../services/earningsService.js";

/** Confirmed subscription statuses — money already accepted (excludes pending/rejected/refunded,cancelled). */
const CONFIRMED_STATUSES = ["active", "expired", "paused"];

const toDouble = (field) => ({ $toDouble: { $ifNull: [`$${field}`, 0] } });

/** Stored amount minus what a stopped subscription returns to the athlete. */
const netOfRefund = (field, refundField) => ({
  $subtract: [toDouble(field), { $ifNull: [`$metadata.stop.${refundField}`, 0] }],
});

/**
 * Read-only finance summary for admin Payments UI.
 * Money owed to athletes (stopped subscriptions and withheld weeks) is taken out of app
 * profit and coach share, so: totalCollected = platformProfit + coachShare + athleteShare.
 * Does not change fee/payout logic.
 */
export const getPaymentsFinanceSummary = async (req, res) => {
  try {
    const [subByCoach, paidByCoach, withheld, athleteTransfers] = await Promise.all([
      Subscription.aggregate([
        {
          $match: {
            deletedAt: null,
            status: { $in: CONFIRMED_STATUSES },
            coachId: { $ne: null },
          },
        },
        {
          $group: {
            _id: "$coachId",
            totalCollected: { $sum: toDouble("amount") },
            stopRefund: { $sum: { $ifNull: ["$metadata.stop.refundAmount", 0] } },
            platformProfit: { $sum: netOfRefund("platformFee", "refundPlatformFee") },
            coachShare: { $sum: netOfRefund("coachNetAmount", "refundCoachShare") },
          },
        },
      ]),
      CoachPayout.aggregate([
        {
          $match: {
            deletedAt: null,
            status: "paid",
            coachId: { $ne: null },
          },
        },
        {
          $group: {
            _id: "$coachId",
            paid: { $sum: toDouble("amount") },
          },
        },
      ]),
      getWithheldTotals(),
      AthleteTransfer.aggregate([{ $group: { _id: null, paid: { $sum: "$amount" } } }]),
    ]);

    const byCoachMap = new Map();

    for (const row of subByCoach) {
      const coachId = String(row._id);
      const held = withheld.byCoach.get(coachId) || { coachShare: 0, platformFee: 0 };
      byCoachMap.set(coachId, {
        coachId,
        totalCollected: toMoney(decimalToNumber(row.totalCollected)),
        platformProfit: toMoney(decimalToNumber(row.platformProfit) - held.platformFee),
        coachShare: toMoney(decimalToNumber(row.coachShare) - held.coachShare),
        athleteShare: toMoney(
          decimalToNumber(row.stopRefund) + held.coachShare + held.platformFee
        ),
        paid: 0,
      });
    }

    for (const row of paidByCoach) {
      const coachId = String(row._id);
      const paid = toMoney(decimalToNumber(row.paid));
      const existing = byCoachMap.get(coachId);
      if (existing) {
        existing.paid = paid;
      } else {
        byCoachMap.set(coachId, {
          coachId,
          totalCollected: 0,
          platformProfit: 0,
          coachShare: 0,
          athleteShare: 0,
          paid,
        });
      }
    }

    let totalCollected = 0;
    let platformProfit = 0;
    let paidToCoaches = 0;
    let coachShareTotal = 0;
    let athleteShare = 0;

    const coachIds = [];
    for (const row of byCoachMap.values()) {
      if (row.totalCollected <= 0 && row.paid <= 0) continue;
      totalCollected += row.totalCollected;
      platformProfit += row.platformProfit;
      paidToCoaches += row.paid;
      coachShareTotal += row.coachShare;
      athleteShare += row.athleteShare;
      coachIds.push(row.coachId);
    }

    const users =
      coachIds.length === 0
        ? []
        : await User.find({
            _id: {
              $in: coachIds
                .filter((id) => mongoose.Types.ObjectId.isValid(id))
                .map((id) => new mongoose.Types.ObjectId(id)),
            },
          })
            .select("firstName lastName email")
            .lean();

    const nameById = new Map(
      users.map((u) => [
        String(u._id),
        {
          name: `${u.firstName || ""} ${u.lastName || ""}`.trim() || u.email || "—",
          email: u.email || "",
        },
      ])
    );

    const byCoach = [];
    for (const row of byCoachMap.values()) {
      if (row.totalCollected <= 0 && row.paid <= 0) continue;
      const owed = toMoney(Math.max(0, row.coachShare - row.paid));
      const info = nameById.get(row.coachId) || { name: "—", email: "" };
      byCoach.push({
        coachId: row.coachId,
        name: info.name,
        email: info.email,
        totalCollected: row.totalCollected,
        platformProfit: row.platformProfit,
        coachShare: row.coachShare,
        athleteShare: row.athleteShare,
        paid: row.paid,
        owed,
      });
    }

    byCoach.sort((a, b) => b.owed - a.owed || b.paid - a.paid || a.name.localeCompare(b.name));

    const paidToAthletes = athleteTransfers[0]?.paid || 0;

    return res.status(200).json({
      success: true,
      data: {
        totalCollected: toMoney(totalCollected),
        platformProfit: toMoney(platformProfit),
        athleteShare: toMoney(athleteShare),
        paidToAthletes: toMoney(paidToAthletes),
        owedToAthletes: toMoney(Math.max(0, athleteShare - paidToAthletes)),
        paidToCoaches: toMoney(paidToCoaches),
        owedToCoaches: toMoney(Math.max(0, coachShareTotal - paidToCoaches)),
        byCoach,
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};
