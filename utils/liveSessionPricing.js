import { toMoney, decimalToNumber } from "./coachNetAmount.js";

export const LIVE_PACK_SIZES = [8, 12];

export const isValidLivePackSize = (n) => LIVE_PACK_SIZES.includes(Number(n));

/**
 * Prices for one live session.
 * Coach net = the hourly price the coach entered. The platform markup
 * (default 50%) is added on top of it, like the subscription fee.
 */
export const getLiveSessionAmounts = (coachHourlyPrice, markupPct) => {
  const coachNetPerSession = toMoney(decimalToNumber(coachHourlyPrice));
  const platformFeePerSession = toMoney((coachNetPerSession * markupPct) / 100);
  const pricePerSession = toMoney(coachNetPerSession + platformFeePerSession);
  return { coachNetPerSession, platformFeePerSession, pricePerSession };
};

/** Prices for a whole pack of `sessions` (8 or 12) sessions. */
export const getLivePackAmounts = (coachHourlyPrice, sessions, markupPct) => {
  const per = getLiveSessionAmounts(coachHourlyPrice, markupPct);
  return {
    ...per,
    sessions,
    amount: toMoney(per.pricePerSession * sessions),
    platformFee: toMoney(per.platformFeePerSession * sessions),
    coachNetAmount: toMoney(per.coachNetPerSession * sessions),
  };
};
