import type { MediaType } from "../media/mediaFile";
import type { Queryable } from "./types";

export interface MediaForPublish {
  mediaType: MediaType;
  mimeType: string;
  fileName: string;
  data: Buffer | null;
  linkedinAssetUrn: string | null;
}

export interface MediaStore {
  findForPublish(postId: number): Promise<MediaForPublish | null>;
  saveAssetUrn(postId: number, urn: string): Promise<void>;
  clearData(postId: number): Promise<void>;
}

export class MediaRepository implements MediaStore {
  constructor(private readonly db: Queryable) {}

  async findForPublish(postId: number): Promise<MediaForPublish | null> {
    const { rows } = await this.db.query(
      `SELECT media_type, mime_type, file_name, data, linkedin_asset_urn FROM post_media WHERE post_id = $1`,
      [postId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      mediaType: r.media_type,
      mimeType: r.mime_type,
      fileName: r.file_name,
      data: r.data,
      linkedinAssetUrn: r.linkedin_asset_urn,
    };
  }

  /** Remembers LinkedIn's id for the uploaded file so a retry doesn't upload it again. */
  async saveAssetUrn(postId: number, urn: string): Promise<void> {
    await this.db.query(`UPDATE post_media SET linkedin_asset_urn = $2 WHERE post_id = $1`, [postId, urn]);
  }

  /** Frees database space once the post is live on LinkedIn. */
  async clearData(postId: number): Promise<void> {
    await this.db.query(`UPDATE post_media SET data = NULL WHERE post_id = $1`, [postId]);
  }
}
