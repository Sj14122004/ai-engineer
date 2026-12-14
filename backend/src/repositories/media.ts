import type { MediaType } from "../media/mediaFile";
import type { Queryable } from "./types";

export interface MediaForPublish {
  position: number;
  mediaType: MediaType;
  mimeType: string;
  fileName: string;
  data: Buffer | null;
  linkedinAssetUrn: string | null;
}

export interface MediaStore {
  /** The post's files in display order (empty when it has none). */
  findForPublish(postId: number): Promise<MediaForPublish[]>;
  saveAssetUrn(postId: number, position: number, urn: string): Promise<void>;
  clearData(postId: number): Promise<void>;
}

export class MediaRepository implements MediaStore {
  constructor(private readonly db: Queryable) {}

  async findForPublish(postId: number): Promise<MediaForPublish[]> {
    const { rows } = await this.db.query(
      `SELECT position, media_type, mime_type, file_name, data, linkedin_asset_urn
         FROM post_media WHERE post_id = $1 ORDER BY position`,
      [postId],
    );
    return rows.map((r) => ({
      position: r.position,
      mediaType: r.media_type,
      mimeType: r.mime_type,
      fileName: r.file_name,
      data: r.data,
      linkedinAssetUrn: r.linkedin_asset_urn,
    }));
  }

  /** Remembers LinkedIn's id for an uploaded file so a retry doesn't upload it again. */
  async saveAssetUrn(postId: number, position: number, urn: string): Promise<void> {
    await this.db.query(
      `UPDATE post_media SET linkedin_asset_urn = $3 WHERE post_id = $1 AND position = $2`,
      [postId, position, urn],
    );
  }

  /** Frees database space once the post is live on LinkedIn. */
  async clearData(postId: number): Promise<void> {
    await this.db.query(`UPDATE post_media SET data = NULL WHERE post_id = $1`, [postId]);
  }
}
