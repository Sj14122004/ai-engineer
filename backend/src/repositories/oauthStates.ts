import type { Queryable } from "./types";

export class OAuthStateRepository {
  constructor(private readonly db: Queryable) {}

  async create(state: string): Promise<void> {
    // Housekeeping: drop abandoned login attempts.
    await this.db.query(`DELETE FROM oauth_states WHERE created_at < now() - interval '1 hour'`);
    await this.db.query(`INSERT INTO oauth_states (state) VALUES ($1)`, [state]);
  }

  /** True only once per state, and only if it is younger than maxAgeMs. */
  async consume(state: string, maxAgeMs: number): Promise<boolean> {
    const { rows } = await this.db.query(
      `DELETE FROM oauth_states WHERE state = $1
       RETURNING (created_at > now() - make_interval(secs => $2::double precision / 1000)) AS fresh`,
      [state, maxAgeMs],
    );
    return rows[0]?.fresh === true;
  }
}
