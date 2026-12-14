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
