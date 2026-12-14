import {
  LinkedInApiError,
  classifyNetworkError,
  classifyStatus,
  parseRetryAfter,
} from "./errors";

export interface LinkedInPublisher {
  /** Creates a public post. Resolves with LinkedIn's post URN; throws LinkedInApiError. */
  createPost(input: { accessToken: string; memberId: string; text: string }): Promise<{ postUrn: string | null }>;
}

export type FetchFn = typeof fetch;

const POSTS_URL = "https://api.linkedin.com/rest/posts";

/**
 * LinkedIn's "little text" format treats these characters as markup.
 * Unescaped, they can cut the post short or make the request fail.
 */
export function escapeLittleText(text: string): string {
  return text.replace(/[\\|{}@[\]()<>#*_~]/g, "\\$&");
}

export async function readErrorMessage(res: Response): Promise<string> {
  const body = await res.text().catch(() => "");
  try {
    const json = JSON.parse(body) as { message?: string; error_description?: string };
    const msg = json.message ?? json.error_description;
    if (msg) return msg.slice(0, 500);
  } catch {
    // not JSON
  }
  return body.slice(0, 500) || res.statusText || "no details";
}

export class HttpLinkedInClient implements LinkedInPublisher {
  constructor(
    private readonly options: { apiVersion: string; timeoutMs: number },
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  async createPost(input: { accessToken: string; memberId: string; text: string }) {
    let res: Response;
    try {
      res = await this.fetchFn(POSTS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
          "Content-Type": "application/json",
          "LinkedIn-Version": this.options.apiVersion,
          "X-Restli-Protocol-Version": "2.0.0",
        },
        body: JSON.stringify({
          author: `urn:li:person:${input.memberId}`,
          commentary: escapeLittleText(input.text),
          visibility: "PUBLIC",
          distribution: {
            feedDistribution: "MAIN_FEED",
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
    } catch (err) {
      throw classifyNetworkError(err);
    }

    if (res.status === 201) {
      return { postUrn: res.headers.get("x-restli-id") };
    }

    const message = await readErrorMessage(res);
    throw new LinkedInApiError(
      `LinkedIn returned ${res.status}: ${message}`,
      classifyStatus(res.status),
      res.status,
      parseRetryAfter(res.headers.get("retry-after")),
    );
  }
}
