import Subscription from "../Models/Subscription.js";
import Coach from "../Models/Coach.js";
import SubscriptionPayment from "../Models/SubscriptionPayment.js";
import WorkoutCalendar from "../Models/WorkoutCalendar.js";
import WorkoutAssignment from "../Models/WorkoutAssignment.js";
import Athlete from "../Models/Athlete.js";
import AthleteResource from "../config/Resources/AthleteResource.js";
import AthleteWorkoutCalendarResource from "../config/Resources/AthleteWorkoutCalendarResource.js";
import { resetTime, getSubscriptionEndDate } from "../utils/resetTime.js";
import { formatExpiredSubscription, formatExpiredUser } from "../utils/expiredFormatters.js";
import WorkoutCalendarResource from "../config/Resources/WorkoutCalendarResource.js";
import NotificationService from "../services/NotificationService.js";
import {
  getSubscriptionAmountsForPlan,
  decimalToNumber,
  getPackagePlan,
  isKnownSubscriptionPlan,
  packagePriceError,
  subscriptionPlanLabel,
} from "../utils/coachNetAmount.js";
import LiveSessionPackage from "../Models/LiveSessionPackage.js";
import LiveSession from "../Models/LiveSession.js";
import { softDeleteAthlete } from "../services/userDeletionService.js";
import { displayName } from "../utils/displayName.js";
import { COACH_INACTIVE_RESPONSE } from "../Middleware/inactiveAthleteAllowlist.js";
import { canAthleteRate } from "./RatingController.js";
import {
  getMaxActiveSubscriptionsPerCoach,
  countCoachOccupiedSlots,
} from "../utils/coachSubscriptionCapacity.js";

export const Subscribe = async (req, res) => {
  try {
    const coachId = req.params.coachId;
    const athleteId = req.userId;
    const athlete = await Athlete.findOne({ userId: athleteId }).populate('userId');

    if (!athlete?.userId) {
      return res.status(404).json({ message: "Athlete not found" });
    }

    if (athlete.userId.status !== "active") {
      return res.status(403).json({
        status: "error",
        code: "ATHLETE_INACTIVE",
        message: "Account is inactive",
      });
    }

    const { subscriptionPlan, paymentMethod, transactionId } = req.body;
    const plan = String(subscriptionPlan || "monthly").toLowerCase();
    if (!isKnownSubscriptionPlan(plan)) {
      return res.status(400).json({
        message: "subscriptionPlan must be monthly, weekly, quarterly, semiannual, or annual",
      });
    }

    // Verify coach exists
    const coach = await Coach.findOne({ userId: coachId }).populate('userId').lean();
    if (!coach) {
      return res.status(404).json({ message: "Coach not found" });
    }

    if (plan === "weekly" && coach.liveSessionsEnabled === true) {
      return res.status(400).json({
        message: "This coach does not offer a weekly subscription",
      });
    }

    if (plan === "weekly" && coach.weeklySubscriptionEnabled !== true) {
      return res.status(400).json({
        message: "This coach does not offer a weekly subscription",
      });
    }

    if (coach.userId?.status !== "active") {
      return res.status(403).json(COACH_INACTIVE_RESPONSE);
    }

    // Check if athlete already has an active subscription with this coach
    const existingSubscription = await Subscription.findOne({
      coachId,
      athleteId,
      status: { $in: ["active", "pending"] }
    });

    if (existingSubscription) {
      return res.status(400).json({
        message: "You already have an active or pending subscription with this coach"
      });
    }

    const [maxActiveSubscriptions, occupiedCount] = await Promise.all([
      getMaxActiveSubscriptionsPerCoach(),
      countCoachOccupiedSlots(coachId),
    ]);

    if (occupiedCount >= maxActiveSubscriptions) {
      return res.status(403).json({
        status: "error",
        code: "COACH_SUBSCRIPTION_LIMIT_REACHED",
        message: "This coach has reached the maximum number of active subscriptions",
        maxActiveSubscriptions,
        activeSubscriptionCount: occupiedCount,
      });
    }

    if (plan === "weekly") {
      const previousBlocking = await Subscription.findOne({
        coachId,
        athleteId,
        deletedAt: null,
        status: { $ne: "rejected" },
      }).select("_id subscriptionPlan");

      if (previousBlocking) {
        const message =
          previousBlocking.subscriptionPlan === "weekly"
            ? "You can subscribe weekly with this coach only once"
            : "You cannot subscribe weekly after a longer plan with this coach";
        return res.status(400).json({ message });
      }
    }

    const packagePlan = getPackagePlan(plan);
    const packageNet = packagePlan ? coach[packagePlan.field] : null;
    if (packagePlan) {
      if (decimalToNumber(packageNet) <= 0) {
        return res.status(400).json({
          message: "This coach does not offer this package",
        });
      }
      const priceError = packagePriceError(
        coach.monthlyPriceEgp,
        packageNet,
        packagePlan.months,
        packagePlan.label
      );
      if (priceError) {
        return res.status(400).json({ message: priceError });
      }
    }

    const startDate = resetTime(new Date());
    const endDate = getSubscriptionEndDate(startDate, plan);
    // instapay payments receipt
    const file = req.file;
    const imageUrl = file ? `/images/${req.uploadFolder}/${file.filename}` : null;

    const { amount, platformFee, coachNetAmount } = getSubscriptionAmountsForPlan(
      coach.monthlyPriceEgp,
      plan,
      packageNet
    );

    const { subscription, subscriptionPayment } = await Subscription.create({
      coachId,
      athleteId,
      subscriptionPlan: plan,
      amount,
      platformFee,
      coachNetAmount,
      currency: "EGP",
      paymentMethod: paymentMethod || 'instapay',
      paymentStatus: "pending",
      transactionId: transactionId || null,
      startDate,
      endDate,
      status: "pending"
    }).then(async (subscription) => {
      const subscriptionPayment = await SubscriptionPayment.create({
        subscriptionId: subscription._id,
        paymentMethod: paymentMethod || 'instapay',
        paymentStatus: "pending",
        transactionId: transactionId || null,
        paymentImage: imageUrl
      });
      return { subscription, subscriptionPayment };
    });

    //send notification to ADMIN
    NotificationService.sendNotification({
      recipientId: process.env.ADMIN_USER_ID,
      senderId: athleteId,
      type: "subscription_request",
      title: "طلب اشتراك من الرياضي",
      message: "طلب اشتراك " + subscriptionPlanLabel(plan) + " من الرياضي " + athlete.userId.firstName + " " + athlete.userId.lastName + " الي المدرب " + coach.userId.firstName + " " + coach.userId.lastName + " يرجى المراجعة والموافقة.",
      data: {
        userId: athleteId,
        email: athlete.email  
      }
    });

    return res.status(201).json({
      message: "Subscription created successfully",
      subscription: {
        id: subscription._id,
        coachId: subscription.coachId,
        subscriptionPlan: subscription.subscriptionPlan,
        amount: decimalToNumber(subscription.amount),
        platformFee: decimalToNumber(subscription.platformFee),
        coachNetAmount: decimalToNumber(subscription.coachNetAmount),
        currency: subscription.currency,
        paymentStatus: subscription.paymentStatus,
        status: subscription.status,
        startDate: subscription.startDate,
        endDate: subscription.endDate,
        paymentMethod: subscriptionPayment.paymentMethod,
        transactionId: subscriptionPayment.transactionId,
        paymentImage: subscriptionPayment.paymentImage
      }
    });

  } catch (error) {
    console.error('Subscribe error:', error);
    return res.status(500).json({
      message: "Failed to create subscription",
      error: error?.message
    });
  }
};

export const getWorkouts = async (req, res) => {
  try {
    const athleteId = req.userId;

    // Find all active subscriptions for the athlete
    const activeSubscriptions = await Subscription.find({
      athleteId,
      status: "active",
      deletedAt: null
    }).lean();

    if (!activeSubscriptions || activeSubscriptions.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "No active subscriptions found"
      });
    }

    // Get all workout calendars for active subscriptions
    const subscriptionIds = activeSubscriptions.map(sub => sub._id);

    const athleteWorkoutCalendars = await WorkoutCalendar.find({
      athleteId,
      subscriptionId: { $in: subscriptionIds },
      status: "active"
    })
      .populate({
        path: 'subscriptionId',
        select: 'startDate endDate subscriptionPlan amount status coachId athleteId'
      })
      .populate({
        path: 'coachId',
        select: 'firstName lastName email phoneNumber profileImage gender'
      })
      .populate({
        path: 'weeks.trainingDays.workoutId',
        select: 'name description workoutType'
      })
      .lean();

    // Drop calendars whose coach/subscription was deleted (populate yields null)
    const validCalendars = (athleteWorkoutCalendars || []).filter(
      (calendar) => calendar.coachId?._id && calendar.subscriptionId?._id
    );

    if (validCalendars.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "No workout calendars found for active subscriptions"
      });
    }

    const coachIds = [
      ...new Set(validCalendars.map((calendar) => calendar.coachId._id.toString())),
    ];
    const canRateByCoachId = new Map(
      await Promise.all(
        coachIds.map(async (coachId) => [coachId, await canAthleteRate(athleteId, coachId)])
      )
    );

    res.status(200).json({
      status: "success",
      message: "Workout calendars retrieved successfully",
      totalCalendars: validCalendars.length,
      data: AthleteWorkoutCalendarResource.collection(validCalendars, canRateByCoachId)
    });

  } catch (error) {
    console.error('Get athlete workouts error:', error);
    res.status(500).json({
      status: "error",
      message: "Failed to retrieve workout calendars",
      error: error.message
    });
  }
};


export const getExpiredWorkouts = async (req, res) => {
  try {
    const athleteId = req.userId;

    const expiredSubscriptions = await Subscription.find({
      athleteId,
      status: "expired",
      deletedAt: null,
    })
      .populate({
        path: "coachId",
        select: "firstName lastName email phoneNumber profileImage gender",
      })
      .sort({ endDate: -1 })
      .lean();

    const validSubscriptions = expiredSubscriptions.filter((sub) => sub.coachId?._id);
    const coachesMap = new Map();

    for (const sub of validSubscriptions) {
      const coachId = sub.coachId._id.toString();

      if (!coachesMap.has(coachId)) {
        coachesMap.set(coachId, {
          coach: formatExpiredUser(sub.coachId),
          expiredSubscriptions: [],
        });
      }

      coachesMap.get(coachId).expiredSubscriptions.push(formatExpiredSubscription(sub));
    }

    const data = await Promise.all(
      Array.from(coachesMap.entries()).map(async ([coachId, entry]) => ({
        ...entry,
        canRate: await canAthleteRate(athleteId, coachId),
        expiredSubscriptionsCount: entry.expiredSubscriptions.length,
      }))
    );

    res.status(200).json({
      status: "success",
      message: "Retrieved expired subscriptions successfully",
      count: data.length,
      expiredCoachesCount: data.length,
      expiredSubscriptionsCount: validSubscriptions.length,
      data,
    });
  } catch (error) {
    console.error("Get athlete expired workouts error:", error);
    res.status(500).json({
      status: "error",
      message: "Failed to retrieve expired subscriptions",
      error: error.message,
    });
  }
};

export const getExpiredCoachCalendars = async (req, res) => {
  try {
    const athleteId = req.userId;
    const { coachId } = req.params;

    const expiredSubscriptions = await Subscription.find({
      athleteId,
      coachId,
      status: "expired",
      deletedAt: null,
    })
      .populate({
        path: "coachId",
        select: "firstName lastName email phoneNumber profileImage gender",
      })
      .sort({ endDate: -1 })
      .lean();

    const validSubscriptions = expiredSubscriptions.filter((sub) => sub.coachId?._id);

    if (validSubscriptions.length === 0) {
      return res.status(404).json({
        status: "error",
        message: "No expired subscriptions found for this coach",
      });
    }

    const subscriptionIds = validSubscriptions.map((sub) => sub._id);
    const calendars = await WorkoutCalendar.find({
      athleteId,
      coachId,
      subscriptionId: { $in: subscriptionIds },
      deletedAt: null,
    })
      .populate({
        path: "weeks.trainingDays.workoutId",
        select: "name description workoutType",
      })
      .lean();

    const calendarBySubscriptionId = new Map(
      calendars.map((calendar) => [calendar.subscriptionId.toString(), calendar])
    );

    const coach = formatExpiredUser(validSubscriptions[0].coachId);
    const data = validSubscriptions.map((sub) => {
      const calendar = calendarBySubscriptionId.get(sub._id.toString());
      return {
        subscription: formatExpiredSubscription(sub),
        calendar: calendar ? WorkoutCalendarResource.single(calendar, sub) : null,
      };
    });

    res.status(200).json({
      status: "success",
      message: "Retrieved expired calendars successfully",
      count: data.length,
      coach,
      canRate: await canAthleteRate(athleteId, coachId),
      data,
    });
  } catch (error) {
    console.error("Get athlete expired coach calendars error:", error);
    res.status(500).json({
      status: "error",
      message: "Failed to retrieve expired calendars",
      error: error.message,
    });
  }
};
export const completeWorkout = async (req, res) => {

  try {

    const athleteId = req.userId;
    const { notes, weekNumber, dayNumber, calendarId, workoutId } = req.body;


    const athleteWorkoutAssignee = await WorkoutAssignment.findOne({
      workoutId: workoutId,
      athleteId: athleteId,
      calendarId: calendarId,
      weekNumber: weekNumber,
      dayNumber: dayNumber,

    });
    if (!athleteWorkoutAssignee) {
      return res.status(404).json({
        status: "error",
        message: "Workout assignment not found"
      });
    }
    // Check if already completed
    if (athleteWorkoutAssignee.status === "completed") {
      return res.status(400).json({
        status: "error",
        message: "Workout already completed"
      });
    }
    athleteWorkoutAssignee.status = "completed";
    athleteWorkoutAssignee.athleteFeedback = notes;
    athleteWorkoutAssignee.completedAt = new Date();
    await athleteWorkoutAssignee.save();
    const calender = await WorkoutCalendar.findOneAndUpdate(
      {
        _id: calendarId,
        "weeks.weekNumber": weekNumber,
        "weeks.trainingDays.dayNumber": dayNumber,
        "weeks.trainingDays.workoutId": workoutId
      }, {
      $set: {
        "weeks.$[week].trainingDays.$[day].completedAt": new Date(),
        "weeks.$[week].trainingDays.$[day].notes": notes

      }
    },
      {
        arrayFilters: [
          { "week.weekNumber": weekNumber },
          { "day.dayNumber": dayNumber }
        ],
        returnDocument: 'after'
      }
    );


    if (!calender) {
      return res.status(404).json({
        status: "error",
        message: "Calendar or training day not found"
      });
    }
    await calender.populate('athleteId', 'firstName lastName');
    const atheleteName = displayName(calender.athleteId);

    //send notification to athlete
    const notificationMessage = `تم إكمال تدريب لليوم ${dayNumber} في الأسبوع ${weekNumber} من الرياضي ${atheleteName}`;
    NotificationService.sendNotification(
      {
        recipientId: calender.coachId,
        senderId: athleteId,
        type: "workout_completed",
        title: "تم إكمال تدريب",
        message: notificationMessage,
        data: {
          calendarId: calender._id.toString(),
          weekNumber: weekNumber,
          dayNumber: dayNumber,
          workoutId: workoutId
        }
      }
    );

    return res.status(200).json({
      status: "success",
      message: "Workout completed successfully",
      data: {
        assignmentId: athleteWorkoutAssignee._id,
        completedAt: athleteWorkoutAssignee.completedAt,
        notes: athleteWorkoutAssignee.athleteFeedback
      }
    });

  }

  catch (error) {
    return res.status(500).json({
      status: "error",
      message: error.message
    });
  }

};
/** Live-session wallet per coach: credits left + next upcoming session. */
const getLivePackagesSummary = async (athleteId) => {
  const packs = await LiveSessionPackage.find({
    athleteId,
    status: "active",
    deletedAt: null,
  })
    .populate("coachId", "firstName lastName profileImage")
    .lean();
  if (!packs.length) return [];
  const upcoming = await LiveSession.find({
    packageId: { $in: packs.map((p) => p._id) },
    status: "scheduled",
    startAt: { $gt: new Date() },
  })
    .sort({ startAt: 1 })
    .select("packageId startAt endAt")
    .lean();
  const nextByPack = new Map();
  for (const s of upcoming) {
    if (!nextByPack.has(String(s.packageId))) nextByPack.set(String(s.packageId), s);
  }
  return packs.map((p) => {
    const next = nextByPack.get(String(p._id));
    return {
      packageId: p._id,
      coachId: p.coachId?._id || p.coachId,
      coachName: p.coachId ? displayName(p.coachId) : null,
      sessions: p.sessions,
      remaining: p.remaining,
      bookableUntil: p.bookableUntil,
      nextSession: next ? { id: next._id, startAt: next.startAt, endAt: next.endAt } : null,
    };
  });
};

export const getProfile = async (req, res) => {
  const athleteId = req.params.athleteId ? req.params.athleteId : req.userId;
  const athlete = await Athlete.findOne({ userId: athleteId })
    .populate("userId");
  if (!athlete) {
    return res.status(404).json(
      {
        status: "error",
        message: "Athlete not exist",

      }
    )
  }
  const viewerId = req.userId?.toString?.() || String(req.userId);
  const targetId = athleteId?.toString?.() || String(athleteId);
  const isOwnProfile = viewerId === targetId;
  const isAdmin = req.user?.role_id?.name === "admin";
  const data = new AthleteResource(athlete, { fullName: isOwnProfile || isAdmin });
  if (isOwnProfile || isAdmin) {
    data.livePackages = await getLivePackagesSummary(targetId);
  }
  return res.status(200).json(
    {
      status: "success",
      message: "profile retrieved successfully",
      data
    }
  )



}
export const listAthletes = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 50);
    const skip = (page - 1) * limit;

    const [result] = await Athlete.aggregate([
      {
        $match: {
          $or: [
            { deletedAt: null },
            { deletedAt: { $exists: false } },
          ],
        },
      },
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "_id",
          as: "user",
        },
      },
      { $unwind: "$user" },
      {
        $match: {
          $or: [
            { "user.deletedAt": null },
            { "user.deletedAt": { $exists: false } },
          ],
          ...(req.query.status
            ? { "user.status": String(req.query.status) }
            : { "user.status": { $ne: "deleted" } }),
        },
      },
      { $sort: { createdAt: -1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          total: [{ $count: "count" }],
        },
      },
    ]);

    const athletes = (result?.data || []).map((athlete) => ({
      ...athlete,
      userId: athlete.user,
    }));
    const total = result?.total?.[0]?.count || 0;
    const totalPages = Math.ceil(total / limit);

    return res.status(200).json({
      status: "success",
      message: "Athletes retrieved successfully",
      data: athletes.map((athlete) => new AthleteResource(athlete, { fullName: true })),
      pagination: {
        currentPage: page,
        totalPages,
        totalAthletes: total,
        limit,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    });
  } catch (error) {
    return res.status(500).json({
      status: "error",
      message: error.message
    });
  }
}

export const adminDeleteAthlete = async (req, res) => {
  try {
    const { athleteId } = req.params;
    const result = await softDeleteAthlete(athleteId);

    if (!result.ok) {
      return res.status(result.status).json({
        status: "error",
        message: result.message,
      });
    }

    return res.status(200).json({
      status: "success",
      message: "Athlete deleted successfully",
    });
  } catch (error) {
    return res.status(500).json({
      status: "error",
      message: error.message,
    });
  }
};

export const changeAthleteStatus = async (req, res, next) => {
  try {
    const { athleteId } = req.params;
    const { status } = req.query;

    if (status !== "active" && status !== "inactive") {
      return res.status(400).json({
        status: "error",
        message: "Invalid status. Use active or inactive",
      });
    }

    const athlete = await Athlete.findOne({
      userId: athleteId,
      $or: [{ deletedAt: null }, { deletedAt: { $exists: false } }],
    }).populate("userId");

    if (!athlete?.userId) {
      return res.status(404).json({
        status: "error",
        message: "Athlete not found",
      });
    }

    const user = athlete.userId;
    const previousStatus = user.status;

    if (status === "inactive" && previousStatus !== "active") {
      return res.status(400).json({
        status: "error",
        message: "Only active athletes can be deactivated",
      });
    }

    if (status === "active" && previousStatus !== "inactive") {
      return res.status(400).json({
        status: "error",
        message: "Only inactive athletes can be reactivated",
      });
    }

    user.status = status;
    await user.save({ validateModifiedOnly: true });

    return res.status(200).json({
      status: "success",
      message: "Athlete status changed successfully",
      data: {
        athleteId,
        previousStatus,
        status,
      },
    });
  } catch (err) {
    next(err);
  }
};