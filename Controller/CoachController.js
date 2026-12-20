
import mongoose from "mongoose";
import { generateToken } from "../utils/jwt.js";
import { logEntityCreation, extractIpAddress } from "../utils/auditLogger.js";
import User from "../Models/User.js";
import Role from "../Models/Role.js";
import Coach from "../Models/Coach.js";
import Certificate from "../Models/Certificate.js";
import CoachResource from "../config/Resources/CoachResource.js";
import CoachResourceForAthelete from "../config/Resources/CoachResourceForAthelete.js";
import Subscription from "../Models/Subscription.js";
import WorkoutCalendar from "../Models/WorkoutCalendar.js";
import Athlete from "../Models/Athlete.js";
import Achievement from "../Models/Achievement.js";
import Conversation from "../Models/Conversation.js";
import Message from "../Models/Message.js";
import { getIO } from "../config/socket.js";
import { updateOpenWeeks, fetchAthleteCalendarData } from "./WorkoutCalendarController.js";
import WorkoutCalendarResource from "../config/Resources/WorkoutCalendarResource.js";
import { resetTime } from "../utils/resetTime.js";
import { athletePriceMongoExpr, buildCoachPackages, decimalToNumber, PACKAGE_PLANS, normalizePackagePrice, toMoney, getSubscriptionAmounts, getPackageSubscriptionAmounts } from "../utils/coachNetAmount.js";
import { formatExpiredSubscription, formatExpiredUser } from "../utils/expiredFormatters.js";
import { displayName } from "../utils/displayName.js";
import sanitizeHtml from "sanitize-html";
import Gallery from "../Models/Gallery.js";
import { sendCoachActivationEmail } from "../utils/email.js";
import NotificationService from "../services/NotificationService.js";
import CoachProfileReviewService from "../services/CoachProfileReviewService.js";
import CoachIntroVideoService from "../services/CoachIntroVideoService.js";
import { getLiveSessionSettings } from "../Models/LiveSessionSettings.js";
import CoachProfileReview from "../Models/CoachProfileReview.js";
import {
  formatCoachSpecializations,
  parseCoachSpecializations,
} from "../utils/coachSpecializations.js";
import { findMyRating } from "./RatingController.js";
import {
  getMaxActiveSubscriptionsPerCoach,
  countCoachOccupiedSlots,
  canSubscribeToCoach,
} from "../utils/coachSubscriptionCapacity.js";

const attachPublishedIntroVideos = async (coaches) => {
  const introVideos = await CoachIntroVideoService.getPublishedByUserIds(
    coaches.map((coach) => coach.userId?._id)
  );
  for (const coach of coaches) {
    const id = coach.userId?._id?.toString();
    coach.introVideo = id ? introVideos.get(id) ?? null : null;
  }
};



/**
 * Pure helper: build workout assignment status from an already-loaded calendar.
 * Used by list endpoints and checkWorkoutAssignmentStatus (no DB calls).
 */
const buildWorkoutAssignmentStatus = (calendar) => {
  if (!calendar) {
    return {
      hasCalendar: false,
      currentWeek: null,
      nextOpenWeek: null,
      needsAssignment: {
        currentWeek: true,
        nextWeek: true,
      },
    };
  }

  const now = resetTime(new Date());

  const currentWeek = calendar.weeks.find((week) => {
    const weekStart = resetTime(new Date(week.startDate));
    const weekEnd = resetTime(new Date(week.endDate));
    return now >= weekStart && now <= weekEnd;
  });

  const nextOpenWeek = calendar.weeks.find((week) => {
    const weekStart = resetTime(new Date(week.startDate));
    const daysUntilStart = Math.ceil((weekStart - now) / (1000 * 60 * 60 * 24));
    return (week.isOpen || daysUntilStart <= 2) && weekStart > now;
  });

  let currentWeekUnassignedDays = [];
  let currentWeekNeedsAssignment = false;

  if (currentWeek) {
    currentWeekUnassignedDays = currentWeek.trainingDays
      .filter((day) => !day.isAssigned)
      .map((day) => day.dayNumber);
    currentWeekNeedsAssignment = currentWeekUnassignedDays.length > 0;
  }

  let nextWeekUnassignedDays = [];
  let nextWeekNeedsAssignment = true;

  if (nextOpenWeek) {
    nextWeekUnassignedDays = nextOpenWeek.trainingDays
      .filter((day) => !day.isAssigned)
      .map((day) => day.dayNumber);
    nextWeekNeedsAssignment = nextWeekUnassignedDays.length > 0;
  } else {
    nextWeekNeedsAssignment = false;
  }

  return {
    hasCalendar: true,
    currentWeek: currentWeek
      ? {
        weekNumber: currentWeek.weekNumber,
        startDate: resetTime(currentWeek.startDate),
        endDate: resetTime(currentWeek.endDate),
        isOpen: currentWeek.isOpen,
        totalDays: currentWeek.trainingDays.length,
        assignedDays: currentWeek.trainingDays.filter((d) => d.isAssigned).length,
        unassignedDays: currentWeekUnassignedDays,
        hasUnassignedDays: currentWeekNeedsAssignment,
      }
      : null,
    nextOpenWeek: nextOpenWeek
      ? {
        weekNumber: nextOpenWeek.weekNumber,
        startDate: resetTime(nextOpenWeek.startDate),
        endDate: resetTime(nextOpenWeek.endDate),
        isOpen: nextOpenWeek.isOpen,
        totalDays: nextOpenWeek.trainingDays.length,
        assignedDays: nextOpenWeek.trainingDays.filter((d) => d.isAssigned).length,
        unassignedDays: nextWeekUnassignedDays,
        hasUnassignedDays: nextWeekNeedsAssignment,
      }
      : null,
    needsAssignment: {
      currentWeek: currentWeekNeedsAssignment,
      nextWeek: nextWeekNeedsAssignment,
    },
  };
};

const toPlainCalendar = (calendar) => {
  if (!calendar) return null;
  return typeof calendar.toObject === "function" ? calendar.toObject() : calendar;
};

const pickCalendarForSubscription = (calendars, subscription) => {
  const key = subscription._id.toString();
  const month = new Date(subscription.startDate).getMonth() + 1;
  const year = new Date(subscription.startDate).getFullYear();
  return (
    calendars.find(
      (calendar) =>
        calendar.subscriptionId.toString() === key &&
        calendar.month === month &&
        calendar.year === year
    ) ||
    calendars.find((calendar) => calendar.subscriptionId.toString() === key) ||
    null
  );
};

/**
 * Helper function to check workout assignment status using WorkoutCalendar.
 * Ensures calendar exists (create/open weeks), then returns assignment status.
 * Signature unchanged for callers.
 */
const checkWorkoutAssignmentStatus = async (
  athleteId,
  coachId,
  subscriptionId,
  subscriptionStart,
  subscriptionEnd,
  status = "active"
) => {
  const { calendar } = await fetchAthleteCalendarData(coachId, athleteId, status);
  return buildWorkoutAssignmentStatus(toPlainCalendar(calendar));
};

/**
 * Admin: start a read-only "view as coach" session.
 * Returns a short-lived access token for the coach (no refresh token).
 * auth.js blocks every non-GET request made with this token.
 */
export const adminViewAsCoach = async (req, res, next) => {
  try {
    const { coachId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(coachId)) {
      return res.status(400).json({ status: "error", message: "Invalid coach id" });
    }

    const coach = await User.findOne({ _id: coachId, deletedAt: null })
      .populate("role_id")
      .lean();
    if (!coach || coach.role_id?.name !== "coach") {
      return res.status(404).json({ status: "error", message: "Coach not found" });
    }

    const token = generateToken(
      { userId: coach._id, email: coach.email, impersonatedBy: req.userId, readOnly: true },
      { expiresIn: "30m" }
    );

    logEntityCreation({
      userId: req.userId,
      targetUserId: coach._id,
      targetRole: "coach",
      entityType: "coach",
      entityId: coach._id,
      fieldName: "view_as_session",
      data: "admin started read-only view-as session",
      ipAddress: extractIpAddress(req),
    });

    return res.status(200).json({
      status: "success",
      data: {
        token,
        token_type: "Bearer",
        expiresIn: 1800,
        readOnly: true,
        coach: {
          id: coach._id,
          name: coach.name,
          email: coach.email,
          role: coach.role_id?.name,
        },
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getCoaches = async (req, res, next) => {
  try {


    const status = req.query?.status || 'active';
    const page = parseInt(req.query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    // Filter parameters
    const gender = req.query?.gender;
    const minPrice = req.query?.minPrice ? parseFloat(req.query.minPrice) : null;
    const maxPrice = req.query?.maxPrice ? parseFloat(req.query.maxPrice) : null;
    const minYearsOfExperience = req.query?.minYearsOfExperience ? parseInt(req.query.minYearsOfExperience) : null;
    const maxYearsOfExperience = req.query?.maxYearsOfExperience ? parseInt(req.query.maxYearsOfExperience) : null;

    // const matchStage = { type: "gym" };

    // Build match conditions
    const matchConditions = {};
    if (status) matchConditions["userId.status"] = status;
    if (gender) matchConditions["userId.gender"] = gender.toLowerCase();

    const q = String(req.query?.q || "").trim();
    if (q) {
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const regex = { $regex: escaped, $options: "i" };
      matchConditions.$or = [
        { "userId.firstName": regex },
        { "userId.lastName": regex },
        { "userId.email": regex },
        { "userId.phoneNumber": regex },
        {
          $expr: {
            $regexMatch: {
              input: {
                $trim: {
                  input: {
                    $concat: [
                      { $ifNull: ["$userId.firstName", ""] },
                      " ",
                      { $ifNull: ["$userId.lastName", ""] },
                    ],
                  },
                },
              },
              regex: escaped,
              options: "i",
            },
          },
        },
      ];
    }

    const coaches = await Coach.aggregate([
      // { $match: matchStage },
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "_id",
          as: "userId"
        }
      },

      { $unwind: "$userId" },
      {
        $lookup: {
          from: "certificates",
          localField: "userId._id",
          foreignField: "userId",
          as: "certificates",
          pipeline: [
            {
              $project: {
                _id: 1,
                name: "$certificateName",
                year: 1,
                image: "$certificateImage"
              }
            }
          ]
        }
      },
      {
        $lookup: {
          from: "achievements",
          localField: "userId._id",
          foreignField: "userId",
          as: "achievements",
          pipeline: [
            {
              $project: {
                _id: 1,
                name: 1,
                rank: 1,
                image: 1
              }
            }
          ]
        }
      },
      {
        $lookup: {
          from: "galleries",
          localField: "userId._id",
          foreignField: "userId",
          as: "galleryImages",
          pipeline: [
            {
              $project: {
                _id: 1,
                imageUrl: 1,
                fileName: 1,
                fileSize: 1,
                mimeType: 1
              }
            }
          ]
        }
      },

      // Apply filters
      ...(Object.keys(matchConditions).length > 0 ? [{ $match: matchConditions }] : []),

      // Filter by price range
      ...(minPrice !== null || maxPrice !== null ? [{
        $match: {
          $expr: {
            $and: [
              ...(minPrice !== null ? [{
                $gte: [athletePriceMongoExpr(), minPrice]
              }] : []),
              ...(maxPrice !== null ? [{
                $lte: [athletePriceMongoExpr(), maxPrice]
              }] : [])
            ]
          }
        }
      }] : []),

      // Filter by years of experience range
      ...(minYearsOfExperience !== null || maxYearsOfExperience !== null ? [{
        $match: {
          $and: [
            ...(minYearsOfExperience !== null ? [{ yearOfExperience: { $gte: minYearsOfExperience } }] : []),
            ...(maxYearsOfExperience !== null ? [{ yearOfExperience: { $lte: maxYearsOfExperience } }] : [])
          ]
        }
      }] : []),

      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [{ $sort: { monthlyPriceEgp: 1, _id: 1 } }, { $skip: skip }, { $limit: limit }]
        }
      }
    ]);

    const total = coaches[0]?.metadata[0]?.total || 0;
    const coachesData = coaches[0]?.data || [];
    const totalPages = Math.ceil(total / limit);
    await attachPublishedIntroVideos(coachesData);
    // const coaches = await Coach.find({ type: "gym"}).populate("userId").lean();

    res.status(200).json({
      "status": "success",
      "message": "Retrieved Data successfully.",
      coaches: CoachResource.collection(
        coachesData,
        req.user?.role_id?.name === 'admin' ? { name: 'admin' } : {},
        req.userId,
        req.user?.role_id?.name === 'admin',
        { athletePrice: true }
      ),
      pagination: {
        currentPage: page,
        totalPages: totalPages,
        totalCoaches: total,
        limit: limit,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    });
  } catch (err) {
    next(err);
  }
};
const findWelcomeAdmin = async () => {
  const adminRole = await Role.findOne({ name: "admin" }).select("_id").lean();
  if (!adminRole) return null;
  return User.findOne({ role_id: adminRole._id })
    .select("firstName lastName")
    .sort({ createdAt: 1 })
    .lean();
};

const sendOpeningCoachMessage = async (conversation, coachUser, athleteUser) => {
  const coachId = coachUser._id;
  const athleteId = athleteUser._id;
  const messageText = "ازاي اقدر اساعدك؟";
  const adminUser = await findWelcomeAdmin();

  if (!adminUser) {
    console.error("Opening coach message skipped: no admin user");
    return conversation;
  }

  const newMessage = await Message.create({
    conversationId: conversation._id,
    senderId: adminUser._id,
    senderRole: "admin",
    text: messageText
  });

  conversation.lastMessage = newMessage._id;
  conversation.lastMessageText = messageText;
  conversation.lastMessageAt = newMessage.createdAt;
  conversation.lastMessageSenderRole = "admin";
  conversation.coachLastReadAt = newMessage.createdAt;
  await conversation.save();

  const athleteName = displayName(athleteUser) || "متدرب";

  NotificationService.sendNotification({
    recipientId: athleteId,
    senderId: adminUser._id,
    type: "chat_message",
    title: displayName(adminUser, { full: true }),
    message: messageText,
    data: {
      conversationId: conversation._id.toString(),
      messageId: newMessage._id.toString()
    }
  }).catch((err) => console.error("Athlete chat notification failed:", err));

  NotificationService.sendNotification({
    recipientId: coachId,
    senderId: athleteId,
    type: "profile_view",
    title: " حد زار بروفايلك 😎",
    message: `الرياضي ${athleteName} دخل شاف بروفايلك، وبعتناله رسالة ترحيبية تلقائيه منك في الشات — كلمه واعرف هدفه في التمرين`,
    data: {
      conversationId: conversation._id.toString()
    }
  }).catch((err) => console.error("Coach profile view notification failed:", err));

  try {
    const io = getIO();
    io.to(`user_${athleteId}`).emit("chat:new_message", {
      message: {
        id: newMessage._id.toString(),
        conversationId: conversation._id.toString(),
        attachments: [],
        text: messageText,
        senderId: adminUser._id.toString(),
        senderRole: "admin",
        createdAt: newMessage.createdAt
      },
      conversationId: conversation._id.toString()
    });
  } catch (_err) {
    console.error("Socket.IO error:", _err);
    // Socket.IO may be unavailable outside the running server.
  }

  return conversation;
};

const openCoachAthleteChat = async (coachUser, athleteUser) => {
  const coachId = coachUser._id;
  const athleteId = athleteUser._id;
  const query = {
    coachId,
    athleteId,
    $nor: [{ type: "admin_coach" }, { type: "admin_athlete" }]
  };

  let conversation = await Conversation.findOne(query);
  if (conversation && conversation.lastMessage != null) {
    return { conversation, showQuestions: false };
  }

  if (conversation && conversation.lastMessage == null) {
    conversation = await sendOpeningCoachMessage(conversation, coachUser, athleteUser);
    return { conversation, showQuestions: true };
  }

  try {
    conversation = await Conversation.create({
      type: "coach_athlete",
      coachId,
      athleteId
    });
  } catch (err) {
    if (err?.code === 11000) {
      const existing = await Conversation.findOne(query);
      if (existing?.lastMessage != null) {
        return { conversation: existing, showQuestions: false };
      }
      if (existing) {
        conversation = await sendOpeningCoachMessage(existing, coachUser, athleteUser);
        return { conversation, showQuestions: true };
      }
      return { conversation: existing, showQuestions: false };
    }
    throw err;
  }

  conversation = await sendOpeningCoachMessage(conversation, coachUser, athleteUser);
  return { conversation, showQuestions: true };
};

export const sendCoachMessageToAthlete = async (req, res, next) => {
  try {
    const coachId = req.params.id;
    const coach = await Coach.findOne({ userId: coachId }).populate("userId");
    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found"
      });
    }

    let conversation = null;
    let showQuestions = false;
    if (req.user?.role_id?.name === "athlete" && coach.userId) {
      const opened = await openCoachAthleteChat(coach.userId, req.user);
      conversation = opened.conversation;
      showQuestions = opened.showQuestions;
    }

    res.status(200).json({
      status: "success",
      message: "CHAT OPENED SUCCESSFULLY",
      conversationId: conversation?._id.toString() || null,
      showQuestions: showQuestions

    });
  } catch (err) {
    next(err);
  }
};

export const getCoachesWithSubscription = async (req, res, next) => {

  try {

    const status = req.query?.status || 'active';
    const isAdmin = req.user?.role_id?.name === 'admin';
    const editMode = req.query.edit == "true" || isAdmin;
    const page = parseInt(req.query.page) || 1;
    const limit = 10;
    const skip = (page - 1) * limit;

    // Filter parameters
    const gender = req.query?.gender;
    const minPrice = req.query?.minPrice ? parseFloat(req.query.minPrice) : null;
    const maxPrice = req.query?.maxPrice ? parseFloat(req.query.maxPrice) : null;
    const minYearsOfExperience = req.query?.minYearsOfExperience ? parseInt(req.query.minYearsOfExperience) : null;
    const maxYearsOfExperience = req.query?.maxYearsOfExperience ? parseInt(req.query.maxYearsOfExperience) : null;
    const weeklySubscriptionEnabled = req.query?.weeklySubscriptionEnabled ? req.query.weeklySubscriptionEnabled === 'true' : null;

    // const matchStage = { type: "gym" };

    // Build match conditions
    const matchConditions = {};
    if (status) matchConditions["userId.status"] = status;
    if (gender) matchConditions["userId.gender"] = gender.toLowerCase();
    if (weeklySubscriptionEnabled !== null) matchConditions["weeklySubscriptionEnabled"] = weeklySubscriptionEnabled;
    // Coaches offering online live sessions (hides suspended coaches)
    const liveOnly = req.query?.liveSessionsEnabled === 'true';
    if (liveOnly) {
      matchConditions["liveSessionsEnabled"] = true;
      matchConditions["liveSuspended"] = { $ne: true };
    }
    // In that list, coaches who cancelled / did not show up too often go to the bottom.
    const liveStrikeLimit = liveOnly ? (await getLiveSessionSettings()).coachWarnAfterCancels : null;

    const coaches = await Coach.aggregate([
      // { $match: matchStage },
      {
        $lookup: {
          from: "users",
          localField: "userId",
          foreignField: "_id",
          as: "userId"
        }
      },
      { $unwind: "$userId" },
      {
        $lookup: {
          from: "subscriptions",
          localField: "userId._id",
          foreignField: "coachId",
          as: "subscriptions"
        }
      },
      {
        $lookup: {
          from: "certificates",
          localField: "userId._id",
          foreignField: "userId",
          as: "certificates",
          pipeline: [
            {
              $project: {
                _id: 1,
                name: "$certificateName",
                year: 1,
                image: "$certificateImage"
              }
            }
          ]
        }
      },
      {
        $lookup: {
          from: "achievements",
          localField: "userId._id",
          foreignField: "userId",
          as: "achievements",
          pipeline: [
            {
              $project: {
                _id: 1,
                name: 1,
                rank: 1,
                image: 1
              }
            }
          ]
        }
      },
      {
        $lookup: {
          from: "galleries",
          localField: "userId._id",
          foreignField: "userId",
          as: "galleries",
          pipeline: [
            {
              $project: {
                _id: 1,
                imageUrl: 1,
                fileName: 1,
                fileSize: 1,
                mimeType: 1
              }
            }
          ]
        }
      },
      // Apply filters
      ...(Object.keys(matchConditions).length > 0 ? [{ $match: matchConditions }] : []),

      // Filter by price range
      ...(minPrice !== null || maxPrice !== null ? [{
        $match: {
          $expr: {
            $and: [
              ...(minPrice !== null ? [{
                $gte: [athletePriceMongoExpr(), minPrice]
              }] : []),
              ...(maxPrice !== null ? [{
                $lte: [athletePriceMongoExpr(), maxPrice]
              }] : [])
            ]
          }
        }
      }] : []),

      // Filter by years of experience range
      ...(minYearsOfExperience !== null || maxYearsOfExperience !== null ? [{
        $match: {
          $and: [
            ...(minYearsOfExperience !== null ? [{ yearOfExperience: { $gte: minYearsOfExperience } }] : []),
            ...(maxYearsOfExperience !== null ? [{ yearOfExperience: { $lte: maxYearsOfExperience } }] : [])
          ]
        }
      }] : []),

      {
        $addFields: {
          liveStrikeTier: liveStrikeLimit === null
            ? 0
            : {
                $cond: [
                  {
                    $gte: [
                      { $add: [{ $ifNull: ["$liveCancelCount", 0] }, { $ifNull: ["$liveNoShowCount", 0] }] },
                      liveStrikeLimit
                    ]
                  },
                  1,
                  0
                ]
              },
          activityTier: {
            $switch: {
              branches: [
                {
                  case: {
                    $gte: [
                      "$userId.lastSeenAt",
                      { $dateSubtract: { startDate: "$$NOW", unit: "day", amount: 1 } }
                    ]
                  },
                  then: 0
                },
                {
                  case: {
                    $gte: [
                      "$userId.lastSeenAt",
                      { $dateSubtract: { startDate: "$$NOW", unit: "day", amount: 7 } }
                    ]
                  },
                  then: 1
                }
              ],
              default: 2
            }
          }
        }
      },
      {
        $facet: {
          metadata: [{ $count: "total" }],
          data: [
            // `_id` tiebreaker keeps skip/limit stable when many coaches share tier+price
            { $sort: { liveStrikeTier: 1, activityTier: 1, monthlyPriceEgp: 1, _id: 1 } },
            { $skip: skip },
            { $limit: limit }
          ]
        }
      }
    ]);

    const total = coaches[0]?.metadata[0]?.total || 0;
    const coachesData = coaches[0]?.data || [];
    const totalPages = Math.ceil(total / limit);
    await attachPublishedIntroVideos(coachesData);

    // Enrich with conversationExists/conversationId for the authenticated athlete
    const coachUserIds = coachesData.map((c) => c.userId?._id).filter(Boolean);
    const existingConversations = await Conversation.find({
      athleteId: req.userId,
      coachId: { $in: coachUserIds }
    })
      .select("coachId")
      .lean();
    const conversationMap = new Map(
      existingConversations.map((c) => [c.coachId.toString(), c._id.toString()])
    );

    const maxActiveSubscriptions = await getMaxActiveSubscriptionsPerCoach();

    res.status(200).json({
      "status": "success",
      "message": "Retrieved Data successfully.",
      coaches: CoachResourceForAthelete.collection(
        coachesData,
        isAdmin ? { name: 'admin' } : {},
        req.userId?req.userId:null,
        editMode,
        conversationMap,
        maxActiveSubscriptions
      ),
      pagination: {
        currentPage: page,
        totalPages: totalPages,
        totalCoaches: total,
        limit: limit,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1
      }
    });
  } catch (err) {
    next(err);
  }
};



export const activateCoach = async (req, res, next) => {
  try {
    const { id } = req.params;
    const coach = await Coach.findOne({ userId: id }).populate("userId");
    if (!coach) {
      return res.status(404).json({
        message: "Coach not found",
      });
    }
    coach.userId.status = "active";
    await coach.userId.save({ validateModifiedOnly: true });
    // TODO: Send email to coach
    try {
      await sendCoachActivationEmail(coach.userId.email, coach.userId.firstName + ' ' + coach.userId.lastName);
    } catch (error) {
      console.error("Error sending coach activation email:", error);
    }
    res.status(200).json({
      message: "Coach activated successfully",
    });
  } catch (err) {
    next(err);
  }
}
export const changeCoachStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.query;
    const coach = await Coach.findOne({ userId: id }).populate("userId");
    if (!coach?.userId) {
      return res.status(404).json({
        message: "Coach not found",
      });
    }
    const oldStatus = coach.userId.status;
    if (status == "active" || status == "rejected" || status == "pending" || status == "inactive") {
      if (status === "inactive" && coach.userId.status !== "active") {
        return res.status(400).json({
          message: "Only active coaches can be deactivated",
        });
      }

      coach.userId.status = status;
      await coach.userId.save({ validateModifiedOnly: true });
      if(status=="active" && oldStatus=="pending"){
        try {
          await sendCoachActivationEmail(coach.userId.email, coach.userId.firstName + ' ' + coach.userId.lastName);
        } catch (error) {
          console.error("Error sending coach activation email:", error);
        }
      }
      if (status == "active" && oldStatus == "inactive") {
        try {
          await NotificationService.sendNotification({
            recipientId: coach.userId._id,
            type: "coach_activated",
            title: "تم تفعيل حسابك",
            message: "تم إعادة تفعيل حسابك. يمكنك استخدام التطبيق الآن",
          });
        } catch (error) {
          console.error("Error sending coach notification:", error);
        }
      }
      if (status == "inactive" && oldStatus == "active") {
        try {
          await NotificationService.sendNotification({
            recipientId: coach.userId._id,
            type: "coach_deactivated",
            title: "تم تعطيل حسابك",
            message: " تم تحويل حسابك الي غير نشط ،لن يكون حسابك متاحًا لاستقبال اشتراكات جديدة من خلال التطبيق مع إمكانية متابعة وإدارة الاشتراكات الحالية بشكل طبيعي . ",
          });
        } catch (error) {
          console.error("Error sending coach notification:", error);
        }
      }
      return res.status(200).json({
        message: "Coach status changed successfully"
      });
    } else if (status == "removed") {
      // TODO: Delete coach from database
      await coach.deleteOne();
      await User.findByIdAndDelete(id);
      return res.status(200).json({
        message: "Coach removed successfully"
      });  
    }
    else {
      return res.status(400).json({
        message: "Invalid status"
      });
    }
  } catch (err) {
    next(err);
  }
}

export const getCoachAthletes = async (req, res, next) => {
  try {
    const coachUserId = req.userId;

    const subscriptions = await Subscription.find({
      coachId: coachUserId,
      status: "active",
      deletedAt: null,
    })
      .populate({
        path: "athleteId",
        select: "firstName lastName email phoneNumber profileImage gender",
      })
      .lean();

    const validSubscriptions = subscriptions.filter((sub) => sub.athleteId?._id);
    const athleteUserIds = [
      ...new Set(validSubscriptions.map((sub) => sub.athleteId._id.toString())),
    ];
    const subscriptionIds = validSubscriptions.map((sub) => sub._id);

    const [athleteRecords, calendars] = await Promise.all([
      Athlete.find({ userId: { $in: athleteUserIds } }).lean(),
      WorkoutCalendar.find({
        coachId: coachUserId,
        subscriptionId: { $in: subscriptionIds },
        deletedAt: null,
      }).lean(),
    ]);

    const athleteDataMap = new Map(
      athleteRecords.map((athlete) => [athlete.userId.toString(), athlete])
    );

    const calendarMap = new Map();
    for (const sub of validSubscriptions) {
      const calendar = pickCalendarForSubscription(calendars, sub);
      if (calendar) calendarMap.set(sub._id.toString(), calendar);
    }

    // Create missing calendars only (preserves previous side effect), in parallel.
    const missingSubs = validSubscriptions.filter(
      (sub) => !calendarMap.has(sub._id.toString())
    );
    if (missingSubs.length > 0) {
      await Promise.all(
        missingSubs.map(async (sub) => {
          try {
            const { calendar } = await fetchAthleteCalendarData(
              coachUserId,
              sub.athleteId._id,
              "active"
            );
            calendarMap.set(sub._id.toString(), toPlainCalendar(calendar));
          } catch (err) {
            console.error(
              `Failed to ensure calendar for subscription ${sub._id}:`,
              err.message
            );
          }
        })
      );
    }

    const athletes = validSubscriptions.map((sub) => {
      const athleteData = athleteDataMap.get(sub.athleteId._id.toString());
      const calendar = calendarMap.get(sub._id.toString());
      if (calendar?.weeks) {
        updateOpenWeeks(calendar);
      }

      return {
        subscriptionId: sub._id,
        athlete: {
          id: sub.athleteId._id,
          name: displayName(sub.athleteId),
          email: sub.athleteId.email,
          phoneNumber: sub.athleteId.phoneNumber,
          profileImage: sub.athleteId.profileImage,
          gender: sub.athleteId.gender || null,
          weight: athleteData?.weight
            ? parseFloat(athleteData.weight.$numberDecimal ?? athleteData.weight)
            : null,
          height: athleteData?.height
            ? parseFloat(athleteData.height.$numberDecimal ?? athleteData.height)
            : null,
          trainingFrequency: athleteData?.trainingFrequency || null,
          inbodyFile: athleteData?.inbodyFile || null,
          dateOfBirth: athleteData?.dateOfBirth
            ? new Date(athleteData.dateOfBirth).toISOString().split("T")[0]
            : null,
          goals: athleteData?.goals || null,
          injuries: athleteData?.injuries || null,
        },
        subscription: {
          plan: sub.subscriptionPlan,
          amount: parseFloat(sub.amount.$numberDecimal ?? sub.amount),
          platformFee: parseFloat(sub.platformFee?.$numberDecimal ?? sub.platformFee ?? 0),
          coachNetAmount: parseFloat(sub.coachNetAmount?.$numberDecimal ?? sub.coachNetAmount ?? 0),
          currency: sub.currency,
          startDate: resetTime(sub.startDate),
          endDate: resetTime(sub.endDate),
          paymentStatus: sub.paymentStatus,
        },
        workoutCalendar: buildWorkoutAssignmentStatus(calendar),
      };
    });

    res.status(200).json({
      status: "success",
      message: "Retrieved athletes successfully",
      count: athletes.length,
      data: athletes,
    });
  } catch (err) {
    console.error("Get coach athletes error:", err);
    next(err);
  }
};

export const getExpiredCoachAthletes = async (req, res, next) => {
  try {
    const coachUserId = req.userId;

    const subscriptions = await Subscription.find({
      coachId: coachUserId,
      status: "expired",
      deletedAt: null,
    })
      .populate({
        path: "athleteId",
        select: "firstName lastName email phoneNumber profileImage gender",
      })
      .sort({ endDate: -1 })
      .lean();

    const validSubscriptions = subscriptions.filter((sub) => sub.athleteId?._id);
    // Unique athletes that have at least one expired subscription with this coach
    const athleteUserIds = [
      ...new Set(validSubscriptions.map((sub) => sub.athleteId._id.toString())),
    ];
    const expiredAthletesCount = athleteUserIds.length;
    const expiredSubscriptionsCount = validSubscriptions.length;

    // Batch-load athlete profiles (no per-subscription DB calls).
    const athleteRecords = await Athlete.find({
      userId: { $in: athleteUserIds },
    }).lean();

    const athleteDataMap = new Map(
      athleteRecords.map((athlete) => [athlete.userId.toString(), athlete])
    );

    const athletesMap = new Map();

    for (const sub of validSubscriptions) {
      const athleteId = sub.athleteId._id.toString();
      const athleteData = athleteDataMap.get(athleteId);

      if (!athletesMap.has(athleteId)) {
        athletesMap.set(athleteId, {
          athlete: {
            id: sub.athleteId._id,
            name: displayName(sub.athleteId),
            email: sub.athleteId.email,
            phoneNumber: sub.athleteId.phoneNumber,
            profileImage: sub.athleteId.profileImage,
            gender: sub.athleteId.gender || null,
            weight: athleteData?.weight
              ? parseFloat(athleteData.weight.$numberDecimal ?? athleteData.weight)
              : null,
            height: athleteData?.height
              ? parseFloat(athleteData.height.$numberDecimal ?? athleteData.height)
              : null,
            trainingFrequency: athleteData?.trainingFrequency || null,
            inbodyFile: athleteData?.inbodyFile || null,
            dateOfBirth: athleteData?.dateOfBirth
              ? new Date(athleteData.dateOfBirth).toISOString().split("T")[0]
              : null,
            goals: athleteData?.goals || null,
            injuries: athleteData?.injuries || null,
          },
          expiredSubscriptions: [],
        });
      }

      athletesMap.get(athleteId).expiredSubscriptions.push(formatExpiredSubscription(sub));
    }

    const athletes = Array.from(athletesMap.values()).map((entry) => ({
      ...entry,
      expiredSubscriptionsCount: entry.expiredSubscriptions.length,
    }));

    res.status(200).json({
      status: "success",
      message: "Retrieved expired athletes successfully",
      count: expiredAthletesCount,
      expiredAthletesCount,
      expiredSubscriptionsCount,
      data: athletes,
    });
  } catch (err) {
    console.error("Get expired coach athletes error:", err);
    next(err);
  }
};
export const getExpiredAthleteCalendar = async (req, res, next) => {
  try {
    const coachUserId = req.userId;
    const athleteId = req.params.athleteId;

    const { items, subscriptions } = await fetchAthleteCalendarData(
      coachUserId,
      athleteId,
      "expired"
    );

    const athleteUser = await User.findById(athleteId)
      .select("firstName lastName email phoneNumber profileImage gender")
      .lean();

    const data = items.map(({ subscription, calendar }) => ({
      subscription: formatExpiredSubscription(subscription),
      calendar: calendar ? WorkoutCalendarResource.single(calendar, subscription) : null,
    }));

    res.status(200).json({
      status: "success",
      message: "Retrieved expired athlete calendars successfully",
      count: subscriptions.length,
      athlete: formatExpiredUser(athleteUser),
      data,
    });
  } catch (err) {
    if (err.message === "No expired subscription found for this athlete") {
      return res.status(404).json({
        status: "error",
        message: err.message,
      });
    }
    console.error("Get expired athlete calendar error:", err);
    next(err);
  }
};
export const getCoachProfile = async (req, res, next) => {
  try {


    const coachId = req.params.id ?? req.userId;
    const editMode = req.query.edit === "true" ? true : false;


    const coach = await Coach.findOne({ userId: coachId }).populate('userId')



    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found"
      });
    }

    // Fetch certificates and achievements using the coach's userId
    const certificates = await Certificate.find({ userId: coach.userId._id }).lean();
    const achievements = await Achievement.find({ userId: coach.userId._id }).lean();
    const galleries = await Gallery.find({ userId: coach.userId._id }).lean();



    // Map certificate fields to match API naming convention
    const mappedCertificates = certificates.map(cert => ({
      _id: cert._id,
      name: cert.certificateName,
      year: cert.year,
      image: cert.certificateImage
    }));

    // Achievements already have correct field names (name, image)
    const mappedAchievements = achievements.map(ach => ({
      _id: ach._id,
      name: ach.name,
      rank: ach.rank,
      image: ach.image
    }));


    // Add them to the coach object
    coach.certificates = mappedCertificates;
    coach.achievements = mappedAchievements;
    coach.galleryImages = galleries;

    const ownerId = coach.userId?._id;
    const isAthleteViewer = req.user?.role_id?.name === "athlete";
    let capacityOptions = {};
    if (isAthleteViewer && ownerId) {
      const [maxActiveSubscriptions, activeSubscriptionCount] = await Promise.all([
        getMaxActiveSubscriptionsPerCoach(),
        countCoachOccupiedSlots(ownerId),
      ]);
      const canSubscribe = await canSubscribeToCoach(ownerId, {
        athleteId: req.userId,
        occupiedCount: activeSubscriptionCount,
        max: maxActiveSubscriptions,
      });
      capacityOptions = {
        maxActiveSubscriptions,
        activeSubscriptionCount,
        canSubscribe,
      };
    }

    const data = new CoachResource(coach, {}, editMode, {
      viewerId: req.userId,
      ...capacityOptions,
    });
    const isOwner = ownerId && req.userId && ownerId.toString() === req.userId.toString();
    if (isOwner) {
      const profileReview = await CoachProfileReviewService.getOwnerReview(ownerId);
      if (profileReview) data.profileReview = profileReview;
    }
    data.introVideo = ownerId
      ? await CoachIntroVideoService.getForProfile(ownerId, { isOwner })
      : null;
    if (isAthleteViewer && ownerId) {
      data.myRating = await findMyRating(req.userId, ownerId);
    }

    res.status(200).json({
      status: "success",
      message: "Retrieved coach successfully",
      data
    });
  } catch (err) {
    next(err);
  }
};
export const addNutritionFile = async (req, res, next) => {
  try {
    console.log(req.body,"req.body");
    console.log(req.file,"req.file");
   
    const subscriptionId = req.params.subscriptionId;
    let subscriptionRecord = await Subscription.findById(subscriptionId);
    if (!subscriptionRecord || subscriptionRecord.status !== "active") {
      return res.status(404).json({
        status: "error",
        message: "Subscription not found or not active"
      });
    }


    const hadNutrition =
      Boolean(subscriptionRecord.nutritionFile) ||
      Boolean(subscriptionRecord.nutritionText);
    // true  → already had file and/or text → update
    // false → neither existed → add new
    const isUpdate = hadNutrition;

    const rawText = typeof req.body.nutritionText === "string"
      ? req.body.nutritionText.trim()
      : "";
    const hasText = rawText.length > 0;

    if (!req.file && !hasText) {
      return res.status(400).json({
        status: "error",
        message: "Send either a nutrition file or nutrition text",
      });
    }

    // Frontend sends only one: file clears text, text clears file
    const updatePayload = req.file
      ? {
          nutritionFile: `/images/${req.uploadFolder}/${req.file.filename}`,
          nutritionText: null,
        }
      : {
          nutritionFile: null,
          nutritionText: sanitizeHtml(rawText),
        };

    await Subscription.findByIdAndUpdate(subscriptionId, updatePayload);
    //send Notification to athlete
    const coachId = req.userId;
    NotificationService.sendNotification({
      recipientId: subscriptionRecord.athleteId,
      senderId: coachId,
      type: isUpdate ? "nutrition_updated" : "nutrition_added",
      title: isUpdate ? "🍎 تم تحديث خطة التغذية" : " 🍎 تم إضافة خطة التغذية",
      message: isUpdate
        ? "قام المدرب بتحديث خطة التغذية الخاصة بك"
        : "قام المدرب بإضافة خطة تغذية جديدة لك",
      data: {
        subscriptionId: subscriptionId.toString(),
        type: isUpdate ? "nutrition_updated" : "nutrition_added",
      },
    });

  } catch (err) {
    next(err);
  }
  return res.status(200).json({
    status: "success",
    message: "Nutrition file added successfully"
  });
};

export const getNutrition = async (req, res, next) => {
  try {
    const subscriptionId = req.params.subscriptionId;
    const subscription = await Subscription.findById(subscriptionId);

    if (!subscription) {
      return res.status(404).json({
        status: "error",
        message: "Subscription not found"
      });
    }

    res.status(200).json({
      status: "success",
      message: "Retrieved nutrition successfully",
      data: {
        nutritionFile: subscription.nutritionFile,
        nutritionText: subscription.nutritionText
      }
    });
  } catch (err) {
    next(err);
  }
};

export const changeWeeklySubscription = async (req, res, next) => {
  try {
    const { weeklySubscriptionEnabled } = req.body;
    if (typeof weeklySubscriptionEnabled !== "boolean") {
      return res.status(400).json({
        status: "error",
        message: "weeklySubscriptionEnabled must be a boolean",
      });
    }

    const coach = await Coach.findOne({ userId: req.userId });
    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found",
      });
    }

    if (weeklySubscriptionEnabled === true && coach.liveSessionsEnabled === true) {
      return res.status(400).json({
        status: "error",
        code: "WEEKLY_NOT_ALLOWED_WITH_LIVE",
        message: "Weekly subscription is not available while live sessions are enabled",
      });
    }

    coach.weeklySubscriptionEnabled = weeklySubscriptionEnabled;
    await coach.save({ validateModifiedOnly: true });

    return res.status(200).json({
      status: "success",
      message: "Weekly subscription status changed successfully",
      data: {
        weeklySubscriptionEnabled: coach.weeklySubscriptionEnabled,
      },
    });
  } catch (err) {
    next(err);
  }
};

const PACKAGE_PRICE_FIELDS = Object.values(PACKAGE_PLANS);

const parsePackageInput = (value) => {
  if (value === null || value === "") return { clear: true };
  const price = typeof value === "number" ? value : parseFloat(String(value).trim());
  if (!Number.isFinite(price)) return { invalid: true };
  return { price };
};

const PACKAGE_ADMIN_ORDER = ["quarterly", "semiannual", "annual"];

export const listCoachPackages = async (req, res, next) => {
  try {
    const coaches = await Coach.find({ deletedAt: null })
      .select("userId monthlyPriceEgp quarterlyPriceEgp semiannualPriceEgp annualPriceEgp")
      .populate({ path: "userId", select: "firstName lastName email deletedAt" })
      .lean();

    const data = [];
    for (const coach of coaches) {
      const user = coach.userId;
      if (!user || user.deletedAt) continue;

      const monthlyPrice = toMoney(decimalToNumber(coach.monthlyPriceEgp));
      const monthly = getSubscriptionAmounts(monthlyPrice);
      const packages = [];
      for (const plan of PACKAGE_ADMIN_ORDER) {
        const spec = PACKAGE_PLANS[plan];
        const price = decimalToNumber(coach[spec.field]);
        if (price <= 0) continue;
        const fullPrice = toMoney(monthlyPrice * spec.months);
        const amounts = getPackageSubscriptionAmounts(monthlyPrice, price, spec.months);
        packages.push({
          plan,
          months: spec.months,
          price: toMoney(price),
          platformFee: amounts.platformFee,
          priceWithFees: amounts.amount,
          fullPrice,
          reducedBy: toMoney(fullPrice - price),
        });
      }
      if (!packages.length) continue;

      data.push({
        id: String(user._id),
        name: displayName(user, { full: true }),
        email: user.email || null,
        monthlyPrice,
        monthlyPlatformFee: monthly.platformFee,
        monthlyPriceWithFees: monthly.amount,
        packages,
      });
    }

    data.sort((a, b) => a.name.localeCompare(b.name, "ar"));
    return res.status(200).json({ data });
  } catch (err) {
    next(err);
  }
};

export const updateCoachPackages = async (req, res, next) => {
  try {
    const body = req.body || {};
    const provided = PACKAGE_PRICE_FIELDS.filter((spec) =>
      Object.prototype.hasOwnProperty.call(body, spec.field)
    );
    if (provided.length === 0) {
      return res.status(422).json({
        message: "Validation error",
        errors: { packages: "أرسل سعر باقة واحدة على الأقل" },
      });
    }

    const coach = await Coach.findOne({ userId: req.userId });
    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found",
      });
    }

    const pendingReview = await CoachProfileReview.findOne({
      userId: req.userId,
      status: "in_review",
    })
      .select("proposedCoach.monthlyPriceEgp")
      .lean();

    const monthlyCandidates = [decimalToNumber(coach.monthlyPriceEgp)];
    if (pendingReview?.proposedCoach?.monthlyPriceEgp != null) {
      monthlyCandidates.push(decimalToNumber(pendingReview.proposedCoach.monthlyPriceEgp));
    }
    const monthlyPrice = Math.min(...monthlyCandidates);

    const errors = {};
    for (const spec of provided) {
      const parsed = parsePackageInput(body[spec.field]);
      if (parsed.invalid) {
        errors[spec.field] = "سعر الباقة غير صالح";
        continue;
      }
      if (parsed.clear) {
        coach[spec.field] = null;
        continue;
      }
      const normalized = normalizePackagePrice(monthlyPrice, parsed.price, spec.months);
      if (!normalized.ok) {
        errors[spec.field] = normalized.price <= 0
          ? `سعر باقة ${spec.label} لازم يكون أكبر من صفر`
          : `سعر باقة ${spec.label} لازم يكون أقل من ${normalized.maxCoachPrice} جنيه`;
        continue;
      }
      coach[spec.field] = normalized.price;
    }

    if (Object.keys(errors).length > 0) {
      return res.status(422).json({
        message: "Validation error",
        errors,
      });
    }

    await coach.save({ validateModifiedOnly: true });

    return res.status(200).json({
      status: "success",
      message: "Package prices saved successfully",
      data: {
        packages: buildCoachPackages(coach.monthlyPriceEgp, coach),
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * Dedicated coach-only endpoint to replace the coach's specializations
 * without touching the rest of the profile. Applies immediately (same
 * pattern as the weekly-subscription toggle) — it does not wait for a
 * profile review. If a profile review is already in review, its proposed
 * specializations are synced so approving it later does not revert this.
 */
export const updateCoachSpecializations = async (req, res, next) => {
  try {
    const parsed = parseCoachSpecializations(req.body?.specializations);
    if (!parsed.provided) {
      return res.status(422).json({
        message: "Validation error",
        errors: { specializations: "يجب إرسال التخصصات المطلوب حفظها" },
      });
    }
    if (parsed.error) {
      return res.status(422).json({
        message: "Validation error",
        errors: { specializations: parsed.error },
      });
    }

    const coach = await Coach.findOne({ userId: req.userId });
    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found",
      });
    }

    coach.specializations = parsed.specializations;
    await coach.save({ validateModifiedOnly: true });

    await CoachProfileReview.updateOne(
      { userId: req.userId, status: "in_review" },
      { $set: { "proposedCoach.specializations": parsed.specializations } }
    );

    return res.status(200).json({
      status: "success",
      message: "Coach specializations updated successfully",
      data: {
        specializations: formatCoachSpecializations(coach.specializations),
      },
    });
  } catch (err) {
    next(err);
  }
};

export const changeCoachTermsStatus = async (req, res, next) => {
  try {
    const coachId = req.userId;
    const { AcceptTermsAndConditions } = req.body;
    if (typeof AcceptTermsAndConditions !== "boolean") {
      return res.status(400).json({
        status: "error",
        message: "AcceptTermsAndConditions must be a boolean"
      });
    }
    const coach = await Coach.findOne({ userId: coachId });
    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found"
      });
    }
    coach.AcceptTermsAndConditions = AcceptTermsAndConditions;
    await coach.save({ validateModifiedOnly: true });
    return res.status(200).json({
      status: "success",
      message: "Terms and conditions status changed successfully",
      data: {
        AcceptTermsAndConditions: coach.AcceptTermsAndConditions
      }
    });
  } catch (err) {
    next(err);
  }
};

export const getCoachTermsStatus = async (req, res, next) => {
  try {
    const coachId = req.userId;
    const coach = await Coach.findOne({ userId: coachId });
    if (!coach) {
      return res.status(404).json({
        status: "error",
        message: "Coach not found"
      });
    }
    return res.status(200).json({
      status: "success",
      message: "Terms and conditions status retrieved successfully",
      data: {
        AcceptTermsAndConditions: coach.AcceptTermsAndConditions
      }
    });
  } catch (err) {
    next(err);
  }
};