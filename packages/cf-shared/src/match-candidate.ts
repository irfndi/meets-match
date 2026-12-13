import type { Gender, User } from "./contracts/user.js";

/**
 * Effect-free wire projection of User for match cards (see contracts/
 * match.ts MatchCandidate schema). Lives outside the Schema-heavy
 * contracts module so cf-api can import it at runtime without pinning
 * the Effect Schema runtime into the bundle; contracts/match.ts
 * re-exports it for compatibility.
 */
export interface MatchCandidateView {
  id: string;
  username?: string;
  displayName?: string;
  bio?: string;
  age?: number;
  birthDate?: string;
  gender?: Gender;
  interests?: readonly string[];
  mediaUrls?: Array<{
    url: string;
    type: "image" | "video";
  }>;
  location?: {
    latitude?: number;
    longitude?: number;
    city?: string;
    country?: string;
  };
  phoneVerified?: boolean;
}

export function toMatchCandidate(user: User): MatchCandidateView {
  const firstRenderable = user.mediaUrls?.find(
    (m) => m.type === "image" || m.type === "video",
  );
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    bio: user.bio,
    age: user.age,
    birthDate: user.birthDate,
    gender: user.gender,
    interests: user.interests,
    mediaUrls: firstRenderable
      ? [
          {
            url: firstRenderable.url,
            type: firstRenderable.type as "image" | "video",
          },
        ]
      : undefined,
    location: user.location
      ? {
          latitude: user.location.latitude,
          longitude: user.location.longitude,
          city: user.location.city,
          country: user.location.country,
        }
      : undefined,
    phoneVerified: user.phoneVerified,
  };
}
