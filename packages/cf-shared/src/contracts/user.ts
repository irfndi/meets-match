import {
  Array,
  Boolean,
  Literals,
  Number,
  String,
  Struct,
  check,
  makeFilter,
  optional,
} from "effect/Schema";

// --- Enums ---

export const Gender = Literals([
  "male",
  "female",
  "other",
  "prefer_not_to_say",
]);
export type Gender = typeof Gender.Type;

/** Daily DM-bypass allowance (defined in the Effect-free preferences
 *  module so cf-bot can import it without pinning the Schema runtime). */
export { DM_BYPASS_DAILY_LIMIT } from "../preferences.js";

// --- Nested Types ---

export const Location = Struct({
  latitude: optional(Number),
  longitude: optional(Number),
  city: optional(String),
  country: optional(String),
  source: optional(Literals(["gps", "geocoded"])),
  lastUpdated: optional(String), // ISO 8601
}).pipe(
  check(
    makeFilter((loc) => {
      const hasLat = loc.latitude != null;
      const hasLon = loc.longitude != null;
      return hasLat === hasLon;
    }),
  ),
);
export type Location = typeof Location.Type;

export const SubscriptionTier = Literals(["free", "premium", "premium_plus"]);
export type SubscriptionTier = typeof SubscriptionTier.Type;

export const Preferences = Struct({
  minAge: optional(Number),
  maxAge: optional(Number),
  genderPreference: optional(Array(String)),
  relationshipType: optional(Array(String)),
  maxDistance: optional(Number),
  notificationsEnabled: optional(Boolean),
  preferredLanguage: optional(String),
  preferredCountry: optional(String),
  premiumTier: optional(String),
});
export type Preferences = typeof Preferences.Type;

// --- Main User Type ---

export const User = Struct({
  id: String,
  username: optional(String),
  displayName: optional(String),
  lastName: optional(String),
  bio: optional(String),
  age: optional(Number),
  birthDate: optional(String),
  gender: optional(Gender),
  interests: optional(Array(String)),
  mediaUrls: optional(
    Array(
      Struct({
        url: String,
        type: Literals(["image", "video"]),
        uploadedAt: String,
      }),
    ),
  ),
  location: optional(Location),
  preferences: optional(Preferences),
  isActive: optional(Boolean),
  isSleeping: optional(Boolean),
  isProfileComplete: optional(Boolean),
  phoneNumber: optional(String),
  phoneVerified: optional(Boolean),
  language: optional(String),
  subscriptionTier: optional(String),
  subscriptionExpiresAt: optional(String),
  dailySwipesUsed: optional(Number),
  dailySwipesResetAt: optional(String),
  dailyLikesUsed: optional(Number),
  dailyLikesResetAt: optional(String),
  dailyDislikesUsed: optional(Number),
  dailyDislikesResetAt: optional(String),
  dailyMediaUsed: optional(Number),
  dailyMediaResetAt: optional(String),
  referralCode: optional(String),
  referredBy: optional(String),
  referralCount: optional(Number),
  referralBonusSwipes: optional(Number),
  dmCredits: optional(Number),
  hiddenFromMatches: optional(Boolean),
  mediaDeletedAt: optional(String),
  lastInteractionAt: optional(String),
  createdAt: optional(String), // ISO 8601
  updatedAt: optional(String),
  lastActive: optional(String),
});
export type User = typeof User.Type;

// --- Request/Response Types ---

export const GetUserRequest = Struct({
  userId: String,
  /** Optional wire projection: only these User fields are returned. */
  fields: optional(Array(String)),
});
export type GetUserRequest = typeof GetUserRequest.Type;

export const GetUserResponse = Struct({
  user: User,
});
export type GetUserResponse = typeof GetUserResponse.Type;

export const CreateUserRequest = Struct({
  user: User,
});
export type CreateUserRequest = typeof CreateUserRequest.Type;

export const CreateUserResponse = Struct({
  user: User,
});
export type CreateUserResponse = typeof CreateUserResponse.Type;

export const UpdateUserRequest = Struct({
  userId: String,
  user: User,
  updateMask: optional(Array(String)),
});
export type UpdateUserRequest = typeof UpdateUserRequest.Type;

export const UpdateUserResponse = Struct({
  success: Boolean,
});
export type UpdateUserResponse = typeof UpdateUserResponse.Type;

export const UpdateLastActiveRequest = Struct({
  userId: String,
});
export type UpdateLastActiveRequest = typeof UpdateLastActiveRequest.Type;

export const UpdateLastActiveResponse = Struct({
  success: Boolean,
});
export type UpdateLastActiveResponse = typeof UpdateLastActiveResponse.Type;

export const UpdateLastRemindedAtRequest = Struct({
  userId: String,
});
export type UpdateLastRemindedAtRequest =
  typeof UpdateLastRemindedAtRequest.Type;

export const UpdateLastRemindedAtResponse = Struct({
  success: Boolean,
});
export type UpdateLastRemindedAtResponse =
  typeof UpdateLastRemindedAtResponse.Type;

// --- Service Interface (for Service Bindings) ---

export interface UserService {
  readonly getUser: (req: GetUserRequest) => Promise<GetUserResponse>;
  readonly createUser: (req: CreateUserRequest) => Promise<CreateUserResponse>;
  readonly updateUser: (req: UpdateUserRequest) => Promise<UpdateUserResponse>;
  readonly updateLastActive: (
    req: UpdateLastActiveRequest,
  ) => Promise<UpdateLastActiveResponse>;
  readonly updateLastRemindedAt: (
    req: UpdateLastRemindedAtRequest,
  ) => Promise<UpdateLastRemindedAtResponse>;
}
