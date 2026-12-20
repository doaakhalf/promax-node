
import subscription from "../Models/Subscription.js";
import SubscriptionPayment from "../Models/SubscriptionPayment.js";
import SubscriptionPaymentResource from "../config/Resources/SubscriptionPaymentResource.js";
import {fetchAthleteCalendarData} from "./WorkoutCalendarController.js";
import NotificationService from "../services/NotificationService.js";
import { resetTime, getSubscriptionEndDate } from "../utils/resetTime.js";
import { displayName } from "../utils/displayName.js";
import { subscriptionPlanLabel } from "../utils/coachNetAmount.js";

// خريطة رسائل الإشعارات لكل حالة اشتراك
const STATUS_NOTIFICATIONS = {
    active: {
        athlete: {
            type: "subscription_approved",
            title: "🎉 تم تأكيد اشتراكك",
            message: ({ coachName }) =>
                `مبروك! 🎉 تم تأكيد اشتراكك مع المدرب ${coachName} بنجاح. سيبدأ المدرب بإضافة تمارينك قريبًا، ترقّب التحديثات في التطبيق 💪`
        },
        coach: {
            type: "subscription_approved",
            title: "🏆 متدرب جديد في فريقك!",
            message: ({ athleteName, plan, planLabel }) =>
                (plan === "weekly"
                    ? `🎉 مبروك! انضم المتدرب ${athleteName} إليك باشتراك أسبوعي. يمكنك البدء بإضافة تمارينه فورًا — الأسبوع مفتوح الآن، ابدأ رحلتكما معًا! 💪`
                    : `🎉 مبروك! انضم المتدرب ${athleteName} إليك باشتراك ${planLabel}. يمكنك البدء بإضافة تمارينه فورًا — الأسبوع الأول مفتوح الآن. ابدأ رحلتكما معًا! 💪`)
                + `\n\nℹ️ تنبيه: لاستحقاق مبلغ الأسبوع كاملًا، أضف تمارين الأسبوع بالكامل، ثم تابع المتدرب في جميع أيام التمارين. إذا تابعت يومًا واحدًا من ٣ أيام، أو يومين من ٣، يُحتسب جزء من المبلغ بنسبة أيام المتابعة.`
        }
    },
    rejected: {
        athlete: {
            type:"subscription_rejected",
            title: "❌ تم رفض الاشتراك",
            message: ({ coachName, rejectionReason }) =>
                `تم رفض طلب اشتراكك مع المدرب ${coachName}${rejectionReason ? ` - السبب: ${rejectionReason}` : ''}. يمكنك التواصل مع الدعم لمزيد من التفاصيل.`
        }
    },
    refunded: {
        athlete: {
            type:"subscription_refunded",
            title: "💰 تم استرداد المبلغ",
            message: ({ coachName }) => `تم استرداد مبلغ اشتراكك مع المدرب ${coachName} بنجاح.`
        }
    }
};

export const activatePayment=async(req,res)=>{
    try {
        const PaymentId=req.params.paymentId;
        const subscriptionRecord=await subscription.findById(PaymentId);
        await subscriptionRecord.populate('coachId', 'firstName lastName email phoneNumber profileImage');
        await subscriptionRecord.populate('athleteId', 'firstName lastName email phoneNumber profileImage');

        subscriptionRecord.paymentStatus = req.body.status;
        subscriptionRecord.status = req.body.status;

        const startDate = resetTime(new Date());
        subscriptionRecord.startDate = startDate;
        subscriptionRecord.endDate = getSubscriptionEndDate(startDate, subscriptionRecord.subscriptionPlan);
        
        const SubscriptionPaymentRecord=await SubscriptionPayment.findOne({subscriptionId: PaymentId});
        SubscriptionPaymentRecord.status = req.body.status;

        SubscriptionPaymentRecord.verifiedAt = new Date();
        SubscriptionPaymentRecord.verifiedBy = req.userId;
        SubscriptionPaymentRecord.rejectionReason =req.body.rejectionReason || null;
        await subscriptionRecord.save();
        await SubscriptionPaymentRecord.save();

        const notificationsConfig = STATUS_NOTIFICATIONS[req.body.status];
        if (notificationsConfig) {
            try {
                if (req.body.status === "active") {
                    try {
                        await fetchAthleteCalendarData(subscriptionRecord.coachId, subscriptionRecord.athleteId);
                    } catch (calendarError) {
                        console.error('Error creating athlete calendar on activation:', calendarError);
                    }
                }

                const coachName = displayName(subscriptionRecord.coachId);
                const athleteName = displayName(subscriptionRecord.athleteId);
                const rejectionReason = req.body.rejectionReason || null;
                const plan = subscriptionRecord.subscriptionPlan;
                const planLabel = subscriptionPlanLabel(plan);

                const baseData = {
                    subscriptionId: subscriptionRecord._id.toString(),
                    coachId: subscriptionRecord.coachId._id.toString(),
                    athleteId: subscriptionRecord.athleteId._id.toString(),
                    coachName,
                    athleteName
                };

                const notificationPromises = [];

                if (notificationsConfig.athlete) {
                    notificationPromises.push(NotificationService.sendNotification({
                        recipientId: subscriptionRecord.athleteId._id,
                        senderId: req.userId,
                        type: notificationsConfig.athlete.type,
                        title: notificationsConfig.athlete.title,
                        message: notificationsConfig.athlete.message({ coachName, athleteName, rejectionReason }),
                        data: baseData
                    }));
                }

                if (notificationsConfig.coach) {
                    notificationPromises.push(NotificationService.sendNotification({
                        recipientId: subscriptionRecord.coachId._id,
                        senderId: req.userId,
                        type: notificationsConfig.coach.type,
                        title: notificationsConfig.coach.title,
                        message: notificationsConfig.coach.message({ coachName, athleteName, rejectionReason, plan, planLabel }),
                        data: baseData
                    }));
                }

                await Promise.all(notificationPromises);

            } catch (error) {
                console.error('Error sending subscription status notification:', error);
            }
        }

        return res.status(200).json({success:true,data:subscriptionRecord});


        
    } catch (error) {
        return res.status(500).json({success:false,message:error.message});
    }
}

export const getAllSubscriptionPayments=async(req,res)=>{
    try {
        const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 50);
        const query = { status: "pending" };

        const [subscriptionPayments, total] = await Promise.all([
          SubscriptionPayment.find(query)
            .select("subscriptionId paymentImage uploadedAt verifiedAt verifiedBy status rejectionReason deletedAt")
            .populate({
                path: 'subscriptionId',
               select: 'subscriptionPlan amount platformFee coachNetAmount currency paymentMethod transactionId startDate endDate renewalDate coachId athleteId',
               populate: [
                { path: 'coachId', select: 'firstName lastName email phoneNumber profileImage' },
                { path: 'athleteId', select: 'firstName lastName email phoneNumber profileImage' }
               ]
            })
            .skip((page - 1) * limit)
            .limit(limit)
            .lean(),
          SubscriptionPayment.countDocuments(query)
        ]);
        
        return res.status(200).json(
        {   success:true,
            data:SubscriptionPaymentResource.collection(subscriptionPayments),
            pagination: {
              page,
              limit,
              total,
              totalPages: Math.ceil(total / limit)
            }
        });
    } catch (error) {
        return res.status(500).json({success:false,message:error.message});
    }
}