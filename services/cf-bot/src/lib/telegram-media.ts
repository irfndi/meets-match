import { createLogger } from "@meetsmatch/cf-shared/structured-log";
import type { MyContext } from "../types.js";

const log = createLogger("cf-bot.telegram-media");

const FILE_ID_TTL_SECONDS = 2_592_000; // 30 days; refreshed lazily on use

export type MediaReplyContext = Pick<
  MyContext,
  "replyWithPhoto" | "replyWithVideo"
>;
type PhotoOther = Parameters<MyContext["replyWithPhoto"]>[1];
type VideoOther = Parameters<MyContext["replyWithVideo"]>[1];

function cacheKey(url: string): string {
  return `tgfid:${url}`;
}

async function getCachedFileId(
  kv: KVNamespace | undefined,
  url: string,
): Promise<string | null> {
  if (!kv) return null;
  try {
    return await kv.get(cacheKey(url));
  } catch {
    return null;
  }
}

async function evictFileId(
  kv: KVNamespace | undefined,
  url: string,
): Promise<void> {
  if (!kv) return;
  try {
    await kv.delete(cacheKey(url));
  } catch {
    // Cache hygiene only; a stale entry is evicted on next failure anyway.
  }
}

/** Seed the cache (e.g. with the upload-side file_id) so the first send
 *  does not need to fetch the media from R2 by URL either. */
export async function cacheTelegramFileId(
  kv: KVNamespace | undefined,
  url: string,
  fileId: string,
): Promise<void> {
  if (!kv) return;
  try {
    await kv.put(cacheKey(url), fileId, {
      expirationTtl: FILE_ID_TTL_SECONDS,
    });
  } catch {
    log.warn("cacheTelegramFileId", "Failed to cache Telegram file_id", {
      url,
    });
  }
}

type PhotoMessage = Awaited<ReturnType<MyContext["replyWithPhoto"]>>;
type VideoMessage = Awaited<ReturnType<MyContext["replyWithVideo"]>>;

function photoFileId(msg: PhotoMessage): string | undefined {
  return msg?.photo?.at(-1)?.file_id;
}

function videoFileId(msg: VideoMessage): string | undefined {
  return msg?.video?.file_id;
}

/**
 * Send a photo by cached Telegram `file_id` when available, else by URL.
 * Sending by URL makes Telegram re-download the full object from R2 on
 * every send (hundreds of KB to MB per card); by file_id it serves from
 * its own cache. The file_id returned by a URL send is captured for
 * future sends; a failed cached send evicts and retries by URL.
 */
export async function replyWithPhotoCached(
  ctx: MediaReplyContext,
  kv: KVNamespace | undefined,
  url: string,
  other?: PhotoOther,
): Promise<PhotoMessage> {
  const cached = await getCachedFileId(kv, url);
  if (cached) {
    try {
      return await ctx.replyWithPhoto(cached, other);
    } catch {
      log.warn("replyWithPhotoCached", "Cached file_id failed; evicting", {
        url,
      });
      await evictFileId(kv, url);
    }
  }
  const msg = await ctx.replyWithPhoto(url, other);
  const fileId = photoFileId(msg);
  if (fileId) await cacheTelegramFileId(kv, url, fileId);
  return msg;
}

export async function replyWithVideoCached(
  ctx: MediaReplyContext,
  kv: KVNamespace | undefined,
  url: string,
  other?: VideoOther,
): Promise<VideoMessage> {
  const cached = await getCachedFileId(kv, url);
  if (cached) {
    try {
      return await ctx.replyWithVideo(cached, other);
    } catch {
      log.warn("replyWithVideoCached", "Cached file_id failed; evicting", {
        url,
      });
      await evictFileId(kv, url);
    }
  }
  const msg = await ctx.replyWithVideo(url, other);
  const fileId = videoFileId(msg);
  if (fileId) await cacheTelegramFileId(kv, url, fileId);
  return msg;
}
