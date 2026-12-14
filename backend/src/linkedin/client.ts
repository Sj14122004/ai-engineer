import {
  LinkedInApiError,
  classifyNetworkError,
  classifyStatus,
  parseRetryAfter,
} from "./errors";

export type MediaStatus = "AVAILABLE" | "PROCESSING" | "FAILED" | "WAITING_UPLOAD";

/** Likes, comments and reshares of a published post. */
export interface PostStats {
  reactions: number;
  /** Count per reaction type, e.g. { LIKE: 3, PRAISE: 1 }. */
  reactionsByType: Record<string, number>;
  comments: number;
  reshares: number | null;
}

/** The post body's `content` field: one photo/video, or several photos. */
export function postContent(mediaUrns: string[] | undefined): Record<string, unknown> {
  if (!mediaUrns || mediaUrns.length === 0) return {};
  if (mediaUrns.length === 1) return { content: { media: { id: mediaUrns[0] } } };
  return { content: { multiImage: { images: mediaUrns.map((id) => ({ id })) } } };
}

export interface LinkedInPublisher {
  /** Creates a public post. Resolves with LinkedIn's post URN; throws LinkedInApiError. */
  createPost(input: {
    accessToken: string;
    memberId: string;
    text: string;
    /** One photo/video, or 2-20 photos. */
    mediaUrns?: string[];
  }): Promise<{ postUrn: string | null }>;

  /** Uploads a photo and returns its urn:li:image:… id. */
  uploadImage(input: { accessToken: string; memberId: string; data: Buffer }): Promise<string>;

  /** Uploads a video (in the parts LinkedIn asks for) and returns its urn:li:video:… id. */
  uploadVideo(input: { accessToken: string; memberId: string; data: Buffer }): Promise<string>;

  /** Whether LinkedIn has finished processing an uploaded photo or video. */
  getMediaStatus(input: { accessToken: string; urn: string }): Promise<MediaStatus>;

  /** Reactions/comments/reshares. LinkedIn only allows this with the r_member_social permission. */
  getPostStats(input: { accessToken: string; postUrn: string }): Promise<PostStats>;
}

export type FetchFn = typeof fetch;

const API = "https://api.linkedin.com/rest";
const UPLOAD_TIMEOUT_MS = 120_000;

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

  private headers(accessToken: string): Record<string, string> {
    return {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      "LinkedIn-Version": this.options.apiVersion,
      "X-Restli-Protocol-Version": "2.0.0",
    };
  }

  /** fetch + LinkedIn error classification. `what` names the step in error messages. */
  private async send(what: string, url: string, init: RequestInit, okStatuses: number[], timeoutMs = this.options.timeoutMs): Promise<Response> {
    let res: Response;
    try {
      res = await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const e = classifyNetworkError(err);
      throw new LinkedInApiError(`${what}: ${e.message}`, e.kind);
    }
    if (okStatuses.includes(res.status)) return res;
    const message = await readErrorMessage(res);
    throw new LinkedInApiError(
      `${what}: LinkedIn returned ${res.status}: ${message}`,
      classifyStatus(res.status),
      res.status,
      parseRetryAfter(res.headers.get("retry-after")),
    );
  }

  async createPost(input: { accessToken: string; memberId: string; text: string; mediaUrns?: string[] }) {
    const res = await this.send(
      "Create post",
      `${API}/posts`,
      {
        method: "POST",
        headers: this.headers(input.accessToken),
        body: JSON.stringify({
          author: `urn:li:person:${input.memberId}`,
          commentary: escapeLittleText(input.text),
          visibility: "PUBLIC",
          distribution: {
            feedDistribution: "MAIN_FEED",
            targetEntities: [],
            thirdPartyDistributionChannels: [],
          },
          ...postContent(input.mediaUrns),
          lifecycleState: "PUBLISHED",
          isReshareDisabledByAuthor: false,
        }),
      },
      [201],
    );
    return { postUrn: res.headers.get("x-restli-id") };
  }

  async uploadImage(input: { accessToken: string; memberId: string; data: Buffer }): Promise<string> {
    const init = await this.send(
      "Start photo upload",
      `${API}/images?action=initializeUpload`,
      {
        method: "POST",
        headers: this.headers(input.accessToken),
        body: JSON.stringify({ initializeUploadRequest: { owner: `urn:li:person:${input.memberId}` } }),
      },
      [200],
    );
    const { value } = (await init.json()) as { value?: { uploadUrl?: string; image?: string } };
    if (!value?.uploadUrl || !value.image) {
      throw new LinkedInApiError("Start photo upload: LinkedIn response is missing uploadUrl/image", "retryable");
    }

    await this.send(
      "Upload photo",
      value.uploadUrl,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${input.accessToken}`, "Content-Type": "application/octet-stream" },
        body: input.data as unknown as BodyInit,
      },
      [200, 201],
      UPLOAD_TIMEOUT_MS,
    );
    return value.image;
  }

  async uploadVideo(input: { accessToken: string; memberId: string; data: Buffer }): Promise<string> {
    const init = await this.send(
      "Start video upload",
      `${API}/videos?action=initializeUpload`,
      {
        method: "POST",
        headers: this.headers(input.accessToken),
        body: JSON.stringify({
          initializeUploadRequest: {
            owner: `urn:li:person:${input.memberId}`,
            fileSizeBytes: input.data.length,
            uploadCaptions: false,
            uploadThumbnail: false,
          },
        }),
      },
      [200],
    );
    const { value } = (await init.json()) as {
      value?: {
        video?: string;
        uploadToken?: string;
        uploadInstructions?: { uploadUrl: string; firstByte: number; lastByte: number }[];
      };
    };
    if (!value?.video || !value.uploadInstructions?.length) {
      throw new LinkedInApiError("Start video upload: LinkedIn response is missing video/uploadInstructions", "retryable");
    }

    // LinkedIn splits videos into parts; each part's ETag proves it arrived.
    const partIds: string[] = [];
    for (const [i, part] of value.uploadInstructions.entries()) {
      const res = await this.send(
        `Upload video part ${i + 1}/${value.uploadInstructions.length}`,
        part.uploadUrl,
        {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: input.data.subarray(part.firstByte, part.lastByte + 1) as unknown as BodyInit,
        },
        [200, 201],
        UPLOAD_TIMEOUT_MS,
      );
      const etag = res.headers.get("etag");
      if (!etag) throw new LinkedInApiError(`Upload video part ${i + 1}: no ETag in response`, "retryable");
      partIds.push(etag);
    }

    await this.send(
      "Finish video upload",
      `${API}/videos?action=finalizeUpload`,
      {
        method: "POST",
        headers: this.headers(input.accessToken),
        body: JSON.stringify({
          finalizeUploadRequest: { video: value.video, uploadToken: value.uploadToken ?? "", uploadedPartIds: partIds },
        }),
      },
      [200, 201],
    );
    return value.video;
  }

  async getMediaStatus(input: { accessToken: string; urn: string }): Promise<MediaStatus> {
    const kind = input.urn.startsWith("urn:li:video:") ? "videos" : "images";
    const res = await this.send(
      "Check media status",
      `${API}/${kind}/${encodeURIComponent(input.urn)}`,
      { method: "GET", headers: this.headers(input.accessToken) },
      [200],
    );
    const { status } = (await res.json()) as { status?: string };
    if (status === "AVAILABLE") return "AVAILABLE";
    if (status === "PROCESSING_FAILED") return "FAILED";
    if (status === "WAITING_UPLOAD") return "WAITING_UPLOAD";
    return "PROCESSING";
  }

  async getPostStats(input: { accessToken: string; postUrn: string }): Promise<PostStats> {
    const res = await this.send(
      "Read post stats",
      `${API}/socialMetadata/${encodeURIComponent(input.postUrn)}`,
      { method: "GET", headers: this.headers(input.accessToken) },
      [200],
    );
    const body = (await res.json()) as {
      reactionSummaries?: Record<string, { count?: number }>;
      commentSummary?: { count?: number; topLevelCount?: number };
      reshareSummary?: { count?: number };
    };
    const reactionsByType: Record<string, number> = {};
    for (const [type, summary] of Object.entries(body.reactionSummaries ?? {})) {
      reactionsByType[type] = summary?.count ?? 0;
    }
    return {
      reactions: Object.values(reactionsByType).reduce((a, b) => a + b, 0),
      reactionsByType,
      comments: body.commentSummary?.count ?? 0,
      reshares: body.reshareSummary?.count ?? null,
    };
  }
}
