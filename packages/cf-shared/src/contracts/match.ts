import {
  Array,
  Boolean,
  Literals,
  Number,
  String,
  Struct,
  optional,
} from "effect/Schema";
import { Gender, User } from "./user.js";

// --- Enums ---

export const MatchStatus = Literals(["PENDING", "MATCHED", "REJECTED"]);
export type MatchStatus = typeof MatchStatus.Type;

export const MatchAction = Literals(["LIKE", "DISLIKE", "SKIP", "NONE"]);
export type MatchAction = typeof MatchAction.Type;

// --- Main Match Type ---

export const Match = Struct({
  id: String,
  user1Id: String,
  user2Id: String,
  status: optional(MatchStatus),
  score: optional(Number),
  createdAt: optional(String), // ISO 8601
  updatedAt: optional(String),
  matchedAt: optional(String),
  user1Action: optional(MatchAction),
  user2Action: optional(MatchAction),
  likeMessage: optional(
    Struct({
      fromUserId: String,
      text: optional(String),
      mediaUrl: optional(String),
      createdAt: String,
    }),
  ),
});
export type Match = typeof Match.Type;

// --- Slim match candidate (BR: wire projection of User) ---
// The bot renders a match card from exactly these fields (see
// buildMatchCard/buildChatLink in cf-bot) and shows only the first
// image/video. Sending the full User (~2 kB) for every candidate plus
// storing it in the KV match queue wasted most of those bytes.
export const MatchCandidate = Struct({
  id: String,
  username: optional(String),
  displayName: optional(String),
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
      }),
    ),
  ),
  location: optional(
    Struct({
      latitude: optional(Number),
      longitude: optional(Number),
      city: optional(String),
      country: optional(String),
    }),
  ),
  phoneVerified: optional(Boolean),
});
export type MatchCandidate = typeof MatchCandidate.Type;

export function toMatchCandidate(user: typeof User.Type): MatchCandidate {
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
      ? [{ url: firstRenderable.url, type: firstRenderable.type }]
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

// --- Request/Response Types ---

export const GetPotentialMatchesRequest = Struct({
  userId: String,
  limit: optional(Number),
});
export type GetPotentialMatchesRequest = typeof GetPotentialMatchesRequest.Type;

export const GetPotentialMatchesResponse = Struct({
  potentialMatches: Array(MatchCandidate),
});
export type GetPotentialMatchesResponse =
  typeof GetPotentialMatchesResponse.Type;

export const LikeMatchRequest = Struct({
  matchId: String,
  userId: String,
});
export type LikeMatchRequest = typeof LikeMatchRequest.Type;

export const LikeMatchResponse = Struct({
  isMutual: Boolean,
});
export type LikeMatchResponse = typeof LikeMatchResponse.Type;

export const DislikeMatchRequest = Struct({
  matchId: String,
  userId: String,
});
export type DislikeMatchRequest = typeof DislikeMatchRequest.Type;

export const DislikeMatchResponse = Struct({
  success: Boolean,
});
export type DislikeMatchResponse = typeof DislikeMatchResponse.Type;

export const SkipMatchRequest = Struct({
  matchId: String,
  userId: String,
});
export type SkipMatchRequest = typeof SkipMatchRequest.Type;

export const SkipMatchResponse = Struct({
  success: Boolean,
});
export type SkipMatchResponse = typeof SkipMatchResponse.Type;

export const GetMatchListRequest = Struct({
  userId: String,
  status: optional(MatchStatus),
  limit: optional(Number),
  offset: optional(Number),
});
export type GetMatchListRequest = typeof GetMatchListRequest.Type;

export const GetMatchListResponse = Struct({
  matches: Array(Match),
});

/** Joined matches page (BR): each match with its slim other-user candidate. */
export const GetMatchListJoinedResponse = Struct({
  items: Array(
    Struct({
      match: Match,
      other: optional(MatchCandidate),
    }),
  ),
});
export type GetMatchListJoinedResponse = typeof GetMatchListJoinedResponse.Type;
export type GetMatchListResponse = typeof GetMatchListResponse.Type;

export const GetMatchRequest = Struct({
  matchId: String,
});
export type GetMatchRequest = typeof GetMatchRequest.Type;

export const GetMatchResponse = Struct({
  match: Match,
});
export type GetMatchResponse = typeof GetMatchResponse.Type;

export const CreateMatchRequest = Struct({
  user1Id: String,
  user2Id: String,
});
export type CreateMatchRequest = typeof CreateMatchRequest.Type;

export const CreateMatchResponse = Struct({
  id: String,
});
export type CreateMatchResponse = typeof CreateMatchResponse.Type;

// --- Service Interface ---

export interface MatchService {
  readonly getPotentialMatches: (
    req: GetPotentialMatchesRequest,
  ) => Promise<GetPotentialMatchesResponse>;
  readonly likeMatch: (req: LikeMatchRequest) => Promise<LikeMatchResponse>;
  readonly dislikeMatch: (
    req: DislikeMatchRequest,
  ) => Promise<DislikeMatchResponse>;
  readonly skipMatch: (req: SkipMatchRequest) => Promise<SkipMatchResponse>;
  readonly getMatchList: (
    req: GetMatchListRequest,
  ) => Promise<GetMatchListResponse>;
  readonly getMatch: (req: GetMatchRequest) => Promise<GetMatchResponse>;
  readonly createMatch: (
    req: CreateMatchRequest,
  ) => Promise<CreateMatchResponse>;
}
