import "server-only";

import { getSql } from "@/lib/db";
import {
  decryptOutlookToken,
  encryptOutlookToken,
  normalizeGraphEvent,
  type GraphCalendarEvent,
} from "@/lib/outlook-calendar-core";
import type { OutlookEvent } from "@/lib/bulletin-types";

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
}

interface ConnectionRow {
  provider: "outlook";
  refresh_token_cipher: string;
  access_token_cipher: string | null;
  access_token_expires_at: string | null;
  account_email: string | null;
  scopes: string[];
  connected_by: string;
  connected_by_name: string;
  connected_at: string;
  synced_at: string | null;
  sync_status: "pending" | "ok" | "error";
  last_error: string | null;
  updated_at: string;
}

function adminSecret(): string {
  const value = process.env.ADMIN_SECRET;
  if (!value) throw new Error("ADMIN_SECRET is not configured.");
  return value;
}

function oauthConfig() {
  const clientId = process.env.OUTLOOK_CLIENT_ID;
  const clientSecret = process.env.OUTLOOK_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function outlookIsConfigured(): boolean {
  return oauthConfig() !== null;
}

async function tokenRequest(body: URLSearchParams): Promise<TokenResponse> {
  const response = await fetch(
    "https://login.microsoftonline.com/common/oauth2/v2.0/token",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      cache: "no-store",
    }
  );
  if (!response.ok) {
    throw new Error(`Microsoft token exchange returned ${response.status}.`);
  }
  return (await response.json()) as TokenResponse;
}

export async function exchangeOutlookCode(args: {
  code: string;
  redirectUri: string;
}) {
  const config = oauthConfig();
  if (!config) throw new Error("Outlook OAuth is not configured.");
  return tokenRequest(
    new URLSearchParams({
      code: args.code,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      redirect_uri: args.redirectUri,
      grant_type: "authorization_code",
      scope: "Calendars.Read offline_access User.Read",
    })
  );
}

async function graphProfile(accessToken: string) {
  const response = await fetch(
    "https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName",
    {
      headers: { Authorization: `Bearer ${accessToken}` },
      cache: "no-store",
    }
  );
  if (!response.ok) return null;
  return (await response.json()) as {
    mail?: string;
    userPrincipalName?: string;
  };
}

export async function storeOutlookConnection(args: {
  token: TokenResponse;
  staff: { id: string; name: string };
}): Promise<void> {
  if (!args.token.refresh_token) {
    throw new Error("Microsoft did not return an offline refresh token.");
  }
  const profile = await graphProfile(args.token.access_token);
  const expiresAt = new Date(
    Date.now() + Math.max(60, args.token.expires_in - 60) * 1000
  ).toISOString();
  const sql = getSql();
  const scopes = args.token.scope?.split(/\s+/).filter(Boolean) ?? [];
  const now = new Date().toISOString();
  const refreshCipher = encryptOutlookToken(args.token.refresh_token, adminSecret());
  const accessCipher = encryptOutlookToken(args.token.access_token, adminSecret());
  const accountEmail = profile?.mail ?? profile?.userPrincipalName ?? null;
  await sql`
    insert into calendar_connections (
      provider, refresh_token_cipher, access_token_cipher, access_token_expires_at,
      account_email, scopes, connected_by, connected_by_name, connected_at,
      sync_status, last_error, updated_at
    )
    values (
      'outlook', ${refreshCipher}, ${accessCipher}, ${expiresAt},
      ${accountEmail}, ${scopes}, ${args.staff.id}, ${args.staff.name}, ${now},
      'pending', ${null}, ${now}
    )
    on conflict (provider) do update set
      refresh_token_cipher = excluded.refresh_token_cipher,
      access_token_cipher = excluded.access_token_cipher,
      access_token_expires_at = excluded.access_token_expires_at,
      account_email = excluded.account_email,
      scopes = excluded.scopes,
      connected_by = excluded.connected_by,
      connected_by_name = excluded.connected_by_name,
      connected_at = excluded.connected_at,
      sync_status = excluded.sync_status,
      last_error = excluded.last_error,
      updated_at = excluded.updated_at
  `;
}

async function connection(): Promise<ConnectionRow | null> {
  const sql = getSql();
  const rows = await sql<ConnectionRow[]>`
    select * from calendar_connections where provider = 'outlook' limit 1
  `;
  return rows[0] ?? null;
}

async function accessToken(row: ConnectionRow): Promise<string> {
  const secret = adminSecret();
  const stillValid =
    row.access_token_cipher &&
    row.access_token_expires_at &&
    Date.parse(row.access_token_expires_at) > Date.now() + 60_000;
  if (stillValid) {
    const token = decryptOutlookToken(row.access_token_cipher as string, secret);
    if (token) return token;
  }

  const refresh = decryptOutlookToken(row.refresh_token_cipher, secret);
  const config = oauthConfig();
  if (!refresh || !config) throw new Error("The Outlook connection must be renewed.");
  const token = await tokenRequest(
    new URLSearchParams({
      refresh_token: refresh,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: "refresh_token",
      scope: "Calendars.Read offline_access User.Read",
    })
  );
  const sql = getSql();
  const nextAccessCipher = encryptOutlookToken(token.access_token, secret);
  const nextRefreshCipher = token.refresh_token
    ? encryptOutlookToken(token.refresh_token, secret)
    : row.refresh_token_cipher;
  const nextExpiresAt = new Date(
    Date.now() + Math.max(60, token.expires_in - 60) * 1000
  ).toISOString();
  const now = new Date().toISOString();
  await sql`
    update calendar_connections
    set access_token_cipher = ${nextAccessCipher},
        refresh_token_cipher = ${nextRefreshCipher},
        access_token_expires_at = ${nextExpiresAt},
        updated_at = ${now}
    where provider = 'outlook'
  `;
  return token.access_token;
}

async function graphEvents(
  token: string,
  from: string,
  to: string
): Promise<GraphCalendarEvent[]> {
  const params = new URLSearchParams({
    startDateTime: from,
    endDateTime: to,
    "$select":
      "id,subject,bodyPreview,body,start,end,location,onlineMeeting,onlineMeetingUrl,webLink,isCancelled,lastModifiedDateTime",
    "$top": "200",
  });
  let next: string | null = `https://graph.microsoft.com/v1.0/me/calendarView?${params}`;
  const events: GraphCalendarEvent[] = [];
  while (next) {
    const response = await fetch(next, {
      headers: {
        Authorization: `Bearer ${token}`,
        Prefer: 'outlook.timezone="UTC"',
      },
      cache: "no-store",
    });
    if (!response.ok) {
      throw new Error(`Microsoft Graph returned ${response.status}.`);
    }
    const page = (await response.json()) as {
      value?: GraphCalendarEvent[];
      "@odata.nextLink"?: string;
    };
    events.push(...(page.value ?? []));
    next = page["@odata.nextLink"] ?? null;
  }
  return events;
}

export async function syncManagedOutlook(options: {
  now?: Date;
  daysBack?: number;
  daysAhead?: number;
} = {}): Promise<{ synced: number; skipped: number }> {
  if (!outlookIsConfigured()) return { synced: 0, skipped: 0 };
  let row: ConnectionRow | null = null;
  try {
    row = await connection();
  } catch {
    return { synced: 0, skipped: 0 };
  }
  if (!row) return { synced: 0, skipped: 0 };

  const now = options.now ?? new Date();
  const from = new Date(
    now.getTime() - (options.daysBack ?? 14) * 86400000
  ).toISOString();
  const to = new Date(
    now.getTime() + (options.daysAhead ?? 60) * 86400000
  ).toISOString();

  const sql = getSql();
  try {
    const token = await accessToken(row);
    const raw = await graphEvents(token, from, to);
    const events = raw
      .map(normalizeGraphEvent)
      .filter((event): event is OutlookEvent => Boolean(event));
    const syncedAt = new Date().toISOString();
    if (events.length > 0) {
      const eventRows = events.map((event) => ({
        id: event.id,
        external_id: event.externalId,
        subject: event.subject,
        body_preview: event.bodyPreview,
        course: event.course,
        starts_at: event.startsAt,
        ends_at: event.endsAt,
        location: event.location,
        join_url: event.joinUrl,
        web_url: event.webUrl,
        is_cancelled: event.isCancelled,
        source_updated_at: event.sourceUpdatedAt,
        synced_at: syncedAt,
      }));
      await sql`
        insert into outlook_events ${sql(
          eventRows,
          "id",
          "external_id",
          "subject",
          "body_preview",
          "course",
          "starts_at",
          "ends_at",
          "location",
          "join_url",
          "web_url",
          "is_cancelled",
          "source_updated_at",
          "synced_at"
        )}
        on conflict (external_id) do update set
          subject = excluded.subject,
          body_preview = excluded.body_preview,
          course = excluded.course,
          starts_at = excluded.starts_at,
          ends_at = excluded.ends_at,
          location = excluded.location,
          join_url = excluded.join_url,
          web_url = excluded.web_url,
          is_cancelled = excluded.is_cancelled,
          source_updated_at = excluded.source_updated_at,
          synced_at = excluded.synced_at
      `;
    }
    await sql`
      update calendar_connections
      set synced_at = ${syncedAt},
          sync_status = 'ok',
          last_error = ${null},
          updated_at = ${syncedAt}
      where provider = 'outlook'
    `;
    return { synced: events.length, skipped: raw.length - events.length };
  } catch (error) {
    const errMsg = error instanceof Error ? error.message.slice(0, 300) : "Unknown error";
    const nowIso = new Date().toISOString();
    await sql`
      update calendar_connections
      set sync_status = 'error',
          last_error = ${errMsg},
          updated_at = ${nowIso}
      where provider = 'outlook'
    `.catch(() => undefined);
    throw error;
  }
}

export async function getOutlookConnectionHealth() {
  if (!outlookIsConfigured()) {
    return {
      configured: false,
      connected: false,
      accountEmail: null,
      status: "not_configured" as const,
      syncedAt: null,
      lastError: null,
    };
  }
  try {
    const row = await connection();
    return {
      configured: true,
      connected: Boolean(row),
      accountEmail: row?.account_email ?? null,
      status: row?.sync_status ?? ("pending" as const),
      syncedAt: row?.synced_at ?? null,
      lastError: row?.last_error ?? null,
    };
  } catch {
    return {
      configured: true,
      connected: false,
      accountEmail: null,
      status: "error" as const,
      syncedAt: null,
      lastError: "Calendar storage is not available.",
    };
  }
}
