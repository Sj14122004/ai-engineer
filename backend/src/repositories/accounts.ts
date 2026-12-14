import type { Queryable } from "./types";

export interface Account {
  id: number;
  memberId: string;
  displayName: string | null;
  tokenExpiresAt: Date;
  scopes: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface AccountWithToken extends Account {
  accessTokenEncrypted: string;
}

function toAccount(row: any): Account {
  return {
    id: Number(row.id),
    memberId: row.linkedin_member_id,
    displayName: row.display_name,
    tokenExpiresAt: row.token_expires_at,
    scopes: row.scopes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const PUBLIC_COLUMNS =
  "id, linkedin_member_id, display_name, token_expires_at, scopes, created_at, updated_at";

export class AccountRepository {
  constructor(private readonly db: Queryable) {}

  /** Connecting the same LinkedIn member again replaces the stored token. */
  async upsert(input: {
    memberId: string;
    displayName: string | null;
    accessTokenEncrypted: string;
    tokenExpiresAt: Date;
    scopes: string;
  }): Promise<Account> {
    const { rows } = await this.db.query(
      `INSERT INTO linkedin_accounts
         (linkedin_member_id, display_name, access_token_encrypted, token_expires_at, scopes)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (linkedin_member_id) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         access_token_encrypted = EXCLUDED.access_token_encrypted,
         token_expires_at = EXCLUDED.token_expires_at,
         scopes = EXCLUDED.scopes,
         updated_at = now()
       RETURNING ${PUBLIC_COLUMNS}`,
      [input.memberId, input.displayName, input.accessTokenEncrypted, input.tokenExpiresAt, input.scopes],
    );
    return toAccount(rows[0]);
  }

  async list(): Promise<Account[]> {
    const { rows } = await this.db.query(
      `SELECT ${PUBLIC_COLUMNS} FROM linkedin_accounts ORDER BY created_at DESC`,
    );
    return rows.map(toAccount);
  }

  async findById(id: number): Promise<Account | null> {
    const { rows } = await this.db.query(
      `SELECT ${PUBLIC_COLUMNS} FROM linkedin_accounts WHERE id = $1`,
      [id],
    );
    return rows[0] ? toAccount(rows[0]) : null;
  }

  /** Only the worker should need the (still encrypted) token. */
  async findWithToken(id: number): Promise<AccountWithToken | null> {
    const { rows } = await this.db.query(
      `SELECT ${PUBLIC_COLUMNS}, access_token_encrypted FROM linkedin_accounts WHERE id = $1`,
      [id],
    );
    if (!rows[0]) return null;
    return { ...toAccount(rows[0]), accessTokenEncrypted: rows[0].access_token_encrypted };
  }
}
