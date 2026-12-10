/**
 * Telegram Stars price list + invoice-payload validation shared by
 * invoice creation and pre-checkout verification. Keeping the expected
 * amounts in one place means a price change cannot drift between the
 * invoice link and the checkout guard.
 */
export const PREMIUM_STARS = 500;
export const PREMIUM_PLUS_STARS = 1000;
export const DM_CREDIT_STARS = 50;

export interface GiftDef {
  id: string;
  emoji: string;
  name: string;
  stars: number;
}

export const GIFTS: ReadonlyArray<GiftDef> = [
  { id: "rose", emoji: "🌹", name: "Rose", stars: 10 },
  { id: "chocolate", emoji: "🍫", name: "Chocolate", stars: 25 },
  { id: "teddy", emoji: "🧸", name: "Teddy Bear", stars: 50 },
  { id: "diamond", emoji: "💎", name: "Diamond", stars: 100 },
];

function tierStars(tier: string): number | null {
  if (tier === "premium") return PREMIUM_STARS;
  if (tier === "premium_plus") return PREMIUM_PLUS_STARS;
  return null;
}

/**
 * Expected Stars total for an invoice payload paid by `payerId`, or
 * null when the payload is malformed, unknown, or paid by someone
 * other than the embedded buyer. Used at pre-checkout time so a
 * forwarded invoice link cannot be paid by the wrong account (the
 * successful-payment handlers would only discard the result after
 * the money had already moved).
 */
export function expectedStarsForPayload(
  payload: string,
  payerId: string,
): number | null {
  const parts = payload.split("_");

  // dm_credit_<buyer>_<credits>_<target>
  if (parts[0] === "dm" && parts[1] === "credit") {
    const credits = Number(parts[3]);
    if (parts[2] !== payerId || !Number.isInteger(credits) || credits < 1) {
      return null;
    }
    return credits * DM_CREDIT_STARS;
  }

  // premium_<userId>_<tier>
  if (parts[0] === "premium") {
    if (parts[1] !== payerId) return null;
    return tierStars(parts.slice(2).join("_"));
  }

  // gift_premium_<buyer>_<target>_<tier>
  if (parts[0] === "gift" && parts[1] === "premium") {
    if (parts[2] !== payerId) return null;
    return tierStars(parts.slice(4).join("_"));
  }

  // gift_<sender>_<target>_<giftId>
  if (parts[0] === "gift") {
    if (parts[1] !== payerId) return null;
    const gift = GIFTS.find((g) => g.id === parts[3]);
    return gift?.stars ?? null;
  }

  return null;
}
