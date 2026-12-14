import { describe, expect, it, vi } from "vitest";
import { HttpLinkedInClient, escapeLittleText } from "../src/linkedin/client";
import { LinkedInApiError, parseRetryAfter } from "../src/linkedin/errors";

function clientReturning(res: Response | (() => Promise<Response>)) {
  const fetchFn = vi.fn(typeof res === "function" ? res : async () => res);
  return { client: new HttpLinkedInClient({ apiVersion: "202606", timeoutMs: 1000 }, fetchFn as any), fetchFn };
}

const input = { accessToken: "tok", memberId: "abc123", text: "Hi (all) #launch" };

async function errorFrom(promise: Promise<unknown>): Promise<LinkedInApiError> {
  try {
    await promise;
  } catch (err) {
    return err as LinkedInApiError;
  }
  throw new Error("expected an error");
}

describe("HttpLinkedInClient.createPost", () => {
  it("sends the post and returns LinkedIn's post id", async () => {
    const { client, fetchFn } = clientReturning(
      new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:999" } }),
    );
    await expect(client.createPost(input)).resolves.toEqual({ postUrn: "urn:li:share:999" });

    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.linkedin.com/rest/posts");
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer tok");
    expect(headers["LinkedIn-Version"]).toBe("202606");
    const body = JSON.parse(init.body as string);
    expect(body.author).toBe("urn:li:person:abc123");
    expect(body.commentary).toBe("Hi \\(all\\) \\#launch");
    expect(body.lifecycleState).toBe("PUBLISHED");
  });

  it.each([429, 500, 502, 503])("treats %i as retryable", async (status) => {
    const { client } = clientReturning(new Response('{"message":"busy"}', { status }));
    const err = await errorFrom(client.createPost(input));
    expect(err.kind).toBe("retryable");
    expect(err.status).toBe(status);
    expect(err.message).toContain("busy");
  });

  it("passes on Retry-After from a 429", async () => {
    const { client } = clientReturning(new Response("", { status: 429, headers: { "retry-after": "120" } }));
    const err = await errorFrom(client.createPost(input));
    expect(err.retryAfterMs).toBe(120_000);
  });

  it.each([400, 401, 403, 422])("treats %i as permanent", async (status) => {
    const { client } = clientReturning(new Response("{}", { status }));
    expect((await errorFrom(client.createPost(input))).kind).toBe("permanent");
  });

  it("treats a 504 as ambiguous (LinkedIn may have created the post)", async () => {
    const { client } = clientReturning(new Response("", { status: 504 }));
    expect((await errorFrom(client.createPost(input))).kind).toBe("ambiguous");
  });

  it("treats a response timeout as ambiguous", async () => {
    const { client } = clientReturning(async () => {
      throw new DOMException("timed out", "TimeoutError");
    });
    expect((await errorFrom(client.createPost(input))).kind).toBe("ambiguous");
  });

  it("treats 'could not connect' as retryable (request never sent)", async () => {
    const { client } = clientReturning(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    });
    expect((await errorFrom(client.createPost(input))).kind).toBe("retryable");
  });

  it("treats a connection reset as ambiguous", async () => {
    const { client } = clientReturning(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    });
    expect((await errorFrom(client.createPost(input))).kind).toBe("ambiguous");
  });
});

describe("escapeLittleText", () => {
  it("escapes LinkedIn markup characters", () => {
    expect(escapeLittleText("a_b*c~d @x [y] {z} <w> |v| \\")).toBe(
      "a\\_b\\*c\\~d \\@x \\[y\\] \\{z\\} \\<w\\> \\|v\\| \\\\",
    );
  });
});

describe("parseRetryAfter", () => {
  it("reads seconds and HTTP dates", () => {
    expect(parseRetryAfter("30")).toBe(30_000);
    const now = Date.parse("2026-12-14T10:00:00Z");
    expect(parseRetryAfter("Mon, 14 Dec 2026 10:01:00 GMT", now)).toBe(60_000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter("soon")).toBeUndefined();
  });
});

describe("HttpLinkedInClient media uploads", () => {
  const routes = (handlers: Record<string, (init: RequestInit) => Response>) => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      const key = Object.keys(handlers).find((k) => url.includes(k));
      if (!key) throw new Error(`unexpected request ${url}`);
      return handlers[key](init);
    });
    return { client: new HttpLinkedInClient({ apiVersion: "202606", timeoutMs: 1000 }, fetchFn as any), calls };
  };

  it("uploads a photo in two steps and returns its id", async () => {
    const { client, calls } = routes({
      "images?action=initializeUpload": () =>
        Response.json({ value: { uploadUrl: "https://upload.example/img", image: "urn:li:image:1" } }),
      "upload.example/img": () => new Response(null, { status: 201 }),
    });
    const urn = await client.uploadImage({ accessToken: "tok", memberId: "abc123", data: Buffer.from("png") });

    expect(urn).toBe("urn:li:image:1");
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ initializeUploadRequest: { owner: "urn:li:person:abc123" } });
    expect(calls[1].init.method).toBe("PUT");
  });

  it("uploads a video in parts and finalizes with their ETags", async () => {
    const data = Buffer.from("0123456789");
    const { client, calls } = routes({
      "videos?action=initializeUpload": () =>
        Response.json({
          value: {
            video: "urn:li:video:9",
            uploadToken: "tkn",
            uploadInstructions: [
              { uploadUrl: "https://upload.example/p1", firstByte: 0, lastByte: 5 },
              { uploadUrl: "https://upload.example/p2", firstByte: 6, lastByte: 9 },
            ],
          },
        }),
      "upload.example/p1": () => new Response(null, { status: 200, headers: { etag: "e1" } }),
      "upload.example/p2": () => new Response(null, { status: 200, headers: { etag: "e2" } }),
      "videos?action=finalizeUpload": () => new Response(null, { status: 200 }),
    });

    expect(await client.uploadVideo({ accessToken: "tok", memberId: "abc123", data })).toBe("urn:li:video:9");
    expect(Buffer.from(calls[1].init.body as Uint8Array).toString()).toBe("012345");
    expect(Buffer.from(calls[2].init.body as Uint8Array).toString()).toBe("6789");
    expect(JSON.parse(calls[3].init.body as string)).toEqual({
      finalizeUploadRequest: { video: "urn:li:video:9", uploadToken: "tkn", uploadedPartIds: ["e1", "e2"] },
    });
  });

  it("reads processing status", async () => {
    const { client, calls } = routes({ "/rest/videos/": () => Response.json({ status: "PROCESSING_FAILED" }) });
    expect(await client.getMediaStatus({ accessToken: "tok", urn: "urn:li:video:9" })).toBe("FAILED");
    expect(calls[0].url).toContain(encodeURIComponent("urn:li:video:9"));
  });

  it("attaches media to the post", async () => {
    const { client, calls } = routes({
      "/rest/posts": () => new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:5" } }),
    });
    await client.createPost({ accessToken: "tok", memberId: "abc123", text: "hi", mediaUrns: ["urn:li:image:1"] });
    expect(JSON.parse(calls[0].init.body as string).content).toEqual({ media: { id: "urn:li:image:1" } });
  });

  it("sends several photos as a multi-image post", async () => {
    const { client, calls } = routes({
      "/rest/posts": () => new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:6" } }),
    });
    await client.createPost({
      accessToken: "tok",
      memberId: "abc123",
      text: "hi",
      mediaUrns: ["urn:li:image:1", "urn:li:image:2"],
    });
    expect(JSON.parse(calls[0].init.body as string).content).toEqual({
      multiImage: { images: [{ id: "urn:li:image:1" }, { id: "urn:li:image:2" }] },
    });
  });

  it("sends no content for a text-only post", async () => {
    const { client, calls } = routes({
      "/rest/posts": () => new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:7" } }),
    });
    await client.createPost({ accessToken: "tok", memberId: "abc123", text: "hi", mediaUrns: [] });
    expect(JSON.parse(calls[0].init.body as string).content).toBeUndefined();
  });

  it("adds up reactions, comments and reshares", async () => {
    const { client, calls } = routes({
      "/rest/socialMetadata/": () =>
        Response.json({
          reactionSummaries: { LIKE: { count: 4, reactionType: "LIKE" }, PRAISE: { count: 1, reactionType: "PRAISE" } },
          commentSummary: { count: 2, topLevelCount: 2 },
        }),
    });
    const stats = await client.getPostStats({ accessToken: "tok", postUrn: "urn:li:share:9" });
    expect(calls[0].url).toContain(encodeURIComponent("urn:li:share:9"));
    expect(stats).toEqual({ reactions: 5, reactionsByType: { LIKE: 4, PRAISE: 1 }, comments: 2, reshares: null });
  });

  it("reports a 403 on stats as a permanent error with its status", async () => {
    const { client } = routes({ "/rest/socialMetadata/": () => new Response("{}", { status: 403 }) });
    const err = await errorFrom(client.getPostStats({ accessToken: "t", postUrn: "urn:li:share:1" }));
    expect(err.status).toBe(403);
    expect(err.kind).toBe("permanent");
  });

  it("classifies upload errors like other LinkedIn errors", async () => {
    const { client } = routes({ "images?action=initializeUpload": () => new Response("", { status: 503 }) });
    const err = await errorFrom(client.uploadImage({ accessToken: "t", memberId: "m", data: Buffer.from("x") }));
    expect(err.kind).toBe("retryable");
    expect(err.message).toContain("Start photo upload");
  });
});
