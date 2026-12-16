import{Schema,model} from "mongoose";
import {
  COACH_SPECIALIZATION_VALUES,
  MAX_COACH_SPECIALIZATIONS,
} from "../utils/coachSpecializations.js";


const CoachSchema = new Schema({
    userId:{
        type:Schema.Types.ObjectId,
        ref:"User",
        required:true
    },
   type:{
    type:String,
    enum: ['normal', 'gym'],
    default:"normal"
   },
   sport:{
    type:String,
    required:true
   },
  // Multi-select specializations. Only stable English codes are stored
  // (see utils/coachSpecializations.js); Arabic labels are resolved in
  // the API resources, never in the database.
  specializations: {
    type: [
      {
        type: String,
        enum: COACH_SPECIALIZATION_VALUES,
        trim: true,
        lowercase: true,
      },
    ],
    default: [],
    validate: [
      {
        validator: (v) => v.length <= MAX_COACH_SPECIALIZATIONS,
        message: `يمكن اختيار ${MAX_COACH_SPECIALIZATIONS} تخصصات كحد أقصى`,
      },
      {
        validator: (v) => new Set(v).size === v.length,
        message: "لا يمكن تكرار نفس التخصص أكثر من مرة",
      },
    ],
  },
     introduction: {
    type: String,
    default: null
  },
  trainingExperience: {
    type: String,
    required: true
  },
  yearOfExperience: {
    type: Number,
    required: true
  },
  motivation: {
    type: String,
    required: true
  },
  headline: {
    type: String,
    required: true
  },
 
  videoUrl: {
    type: String,
    default: null
  },
  monthlyPriceEgp: {
    type: Schema.Types.Decimal128,
    required: true
  },
  quarterlyPriceEgp: {
    type: Schema.Types.Decimal128,
    default: null
  },
  semiannualPriceEgp: {
    type: Schema.Types.Decimal128,
    default: null
  },
  annualPriceEgp: {
    type: Schema.Types.Decimal128,
    default: null
  },
  instapayLink: {
    type: String,
    default: null
  },
  walletNumber:{
    type: String,
    default: null
  },
  deletedAt: {
    type: Date,
    default: null
  },
  AcceptTermsAndConditions: {
    type: Boolean,
    default: false
  },
  weeklySubscriptionEnabled: {
    type: Boolean,
    default: false
  },
  // Online live (video) sessions
  liveSessionsEnabled: {
    type: Boolean,
    default: false
  },
  // What the coach earns for one hour (platform markup is added on top).
  liveHourlyPriceEgp: {
    type: Number,
    default: null,
    min: 0
  },
  liveNotesAcceptedAt: {
    type: Date,
    default: null
  },
  // Lifetime counters, never reset by a subscription / pack.
  liveCancelCount: {
    type: Number,
    default: 0
  },
  liveNoShowCount: {
    type: Number,
    default: 0
  },
  liveWarningCount: {
    type: Number,
    default: 0
  },
  // Admin or the cancellation cap can hide the coach from live listings.
  liveSuspended: {
    type: Boolean,
    default: false
  },
  ratingAverage: {
    type: Number,
    default: 0,
  },
  ratingCount: {
    type: Number,
    default: 0,
  },
},
{
    timestamps:true
}
)
CoachSchema.index({ userId: 1 });

export default model("Coach", CoachSchema);