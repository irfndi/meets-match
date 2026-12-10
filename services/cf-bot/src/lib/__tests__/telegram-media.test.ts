import { describe, it, expect, vi } from "vitest";
import {
  replyWithPhotoCached,
  replyWithVideoCached,
  cacheTelegramFileId,
} from "../telegram-media.js";

const URL_ = "https://pub-x.r2.dev/u1/123_abc.jpg";

function mockKV(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    get: vi.fn(async (k: string) => store.get(k) ?? null),
    put: vi.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    delete: vi.fn(async (k: string) => {
      store.delete(k);
    }),
    _store: store,
  };
}

function mockCtx(
  photoResult?: { photo: Array<{ file_id: string }> },
  videoResult?: { video: { file_id: string } },
) {
  return {
    replyWithPhoto: vi.fn(async () => photoResult),
    replyWithVideo: vi.fn(async () => videoResult),
  };
}

// Bug caught: Telegram re-downloads the full media object from R2 on
// every send-by-URL (100s of KB per card). A cached file_id avoids it.
describe("replyWithPhotoCached", () => {
  it("sends by cached file_id instead of URL", async () => {
    const kv = mockKV({ [`tgfid:${URL_}`]: "FILE_ID_CACHED" });
    const ctx = mockCtx();
    await replyWithPhotoCached(ctx as never, kv as never, URL_, {
      caption: "hi",
    });
    expect(ctx.replyWithPhoto).toHaveBeenCalledWith("FILE_ID_CACHED", {
      caption: "hi",
    });
  });

  it("captures file_id from a URL send into KV for future sends", async () => {
    const kv = mockKV();
    const ctx = mockCtx({ photo: [{ file_id: "FID_FROM_SEND" }] });
    await replyWithPhotoCached(ctx as never, kv as never, URL_, {});
    expect(ctx.replyWithPhoto).toHaveBeenCalledWith(URL_, {});
    expect(kv._store.get(`tgfid:${URL_}`)).toBe("FID_FROM_SEND");
  });

  it("evicts a stale cached file_id and retries by URL", async () => {
    const kv = mockKV({ [`tgfid:${URL_}`]: "STALE" });
    const ctx = {
      replyWithPhoto: vi
        .fn()
        .mockRejectedValueOnce(new Error("wrong file identifier"))
        .mockResolvedValueOnce({ photo: [{ file_id: "FRESH" }] }),
      replyWithVideo: vi.fn(),
    };
    await replyWithPhotoCached(ctx as never, kv as never, URL_, {});
    expect(ctx.replyWithPhoto).toHaveBeenCalledTimes(2);
    expect(ctx.replyWithPhoto.mock.calls[1][0]).toBe(URL_);
    expect(kv._store.get(`tgfid:${URL_}`)).toBe("FRESH");
  });

  it("falls back to plain URL send without KV", async () => {
    const ctx = mockCtx();
    await replyWithPhotoCached(ctx as never, undefined, URL_, {});
    expect(ctx.replyWithPhoto).toHaveBeenCalledWith(URL_, {});
  });
});

describe("replyWithVideoCached", () => {
  it("captures video file_id from a URL send", async () => {
    const kv = mockKV();
    const ctx = mockCtx(undefined, { video: { file_id: "VID_FID" } });
    await replyWithVideoCached(ctx as never, kv as never, URL_, {});
    expect(kv._store.get(`tgfid:${URL_}`)).toBe("VID_FID");
  });
});

describe("cacheTelegramFileId", () => {
  it("stores upload-side file_id under the media URL key", async () => {
    const kv = mockKV();
    await cacheTelegramFileId(kv as never, URL_, "UPLOAD_FID");
    expect(kv._store.get(`tgfid:${URL_}`)).toBe("UPLOAD_FID");
  });
});
