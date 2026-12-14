import { readErrorMessage, type FetchFn } from "./client";

const AUTHORIZE_URL = "https://www.linkedin.com/oauth/v2/authorization";
const TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
const USERINFO_URL = "https://api.linkedin.com/v2/userinfo";

export interface OAuthSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  scopes: string;
}

export interface TokenResult {
  accessToken: string;
  expiresInSeconds: number;
  scope: string;
}

export interface MemberProfile {
  memberId: string;
  name: string | null;
}

export class LinkedInOAuth {
  constructor(
    private readonly settings: OAuthSettings,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  authorizationUrl(state: string): string {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: this.settings.clientId,
      redirect_uri: this.settings.redirectUri,
      state,
      scope: this.settings.scopes,
    });
    return `${AUTHORIZE_URL}?${params}`;
  }

  async exchangeCode(code: string): Promise<TokenResult> {
    const res = await this.fetchFn(TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: this.settings.redirectUri,
        client_id: this.settings.clientId,
        client_secret: this.settings.clientSecret,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Token exchange failed (${res.status}): ${await readErrorMessage(res)}`);
    }
    const json = (await res.json()) as { access_token?: string; expires_in?: number; scope?: string };
    if (!json.access_token || !json.expires_in) {
      throw new Error("Token exchange response is missing access_token or expires_in");
    }
    return {
      accessToken: json.access_token,
      expiresInSeconds: json.expires_in,
      scope: json.scope ?? this.settings.scopes,
    };
  }

  async fetchProfile(accessToken: string): Promise<MemberProfile> {
    const res = await this.fetchFn(USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`Could not read LinkedIn profile (${res.status}): ${await readErrorMessage(res)}`);
    }
    const json = (await res.json()) as { sub?: string; name?: string };
    if (!json.sub) throw new Error("LinkedIn profile response is missing 'sub'");
    return { memberId: json.sub, name: json.name ?? null };
  }
}
