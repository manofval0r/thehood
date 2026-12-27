import "server-only";

import { getSql } from "@/lib/db";
import type {
  BulletinKind,
  BulletinSource,
  BulletinStatus,
  ClassOccurrenceOverride,
  OutlookEvent,
} from "@/lib/bulletin-types";
import { getOutlookConnectionHealth } from "@/lib/outlook-calendar";
import { getRsvpNames } from "@/lib/bulletin";

export interface BulletinAdminItem {
  id: string;
  kind: BulletinKind;
  source: BulletinSource;
  status: BulletinStatus;
  title: string;
  body: string;
  course: string | null;
  startsAt: string | null;
  endsAt: string | null;
  location: string | null;
  meetingUrl: string | null;
  sourceUrl: string | null;
  pinned: boolean;
  urgent: boolean;
  rsvpEnabled: boolean;
  expiresAt: string | null;
  publishedAt: string | null;
  createdBy: string | null;
  createdByName: string | null;
  updatedAt: string;
}

interface BulletinAdminRow {
  id: string;
  kind: BulletinKind;
  source: BulletinSource;
  status: BulletinStatus;
  title: string;
  body: string;
  course: string | null;
  starts_at: string | null;
  ends_at: string | null;
  location: string | null;
  meeting_url: string | null;
  source_url: string | null;
  pinned: boolean;
  urgent: boolean;
  rsvp_enabled: boolean;
  expires_at: string | null;
  published_at: string | null;
  created_by: string | null;
  created_by_name: string | null;
  updated_at: string;
}

interface OutlookAdminRow {
  id: string;
  external_id: string;
  subject: string;
  body_preview: string;
  course: string | null;
  starts_at: string;
  ends_at: string;
  location: string | null;
  join_url: string | null;
  web_url: string | null;
  is_cancelled: boolean;
  source_updated_at: string;
}

interface OverrideAdminRow {
  id: string;
  occurrence_key: string;
  source_event_id: string | null;
  course: string;
  action: "cancel" | "change";
  status: "active" | "restored";
  original: ClassOccurrenceOverride["original"];
  proposed: ClassOccurrenceOverride["proposed"];
  reason: string;
  created_by: string;
  created_by_name: string;
  created_at: string;
  updated_at: string;
  restored_at: string | null;
}

function item(row: BulletinAdminRow): BulletinAdminItem {
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    status: row.status,
    title: row.title,
    body: row.body,
    course: row.course,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    location: row.location,
    meetingUrl: row.meeting_url,
    sourceUrl: row.source_url,
    pinned: row.pinned,
    urgent: row.urgent,
    rsvpEnabled: row.rsvp_enabled,
    expiresAt: row.expires_at,
    publishedAt: row.published_at,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    updatedAt: row.updated_at,
  };
}

function outlook(row: OutlookAdminRow): OutlookEvent {
  return {
    id: row.id,
    externalId: row.external_id,
    subject: row.subject,
    bodyPreview: row.body_preview,
    course: row.course,
    startsAt: row.starts_at,
    endsAt: row.ends_at,
    location: row.location,
    joinUrl: row.join_url,
    webUrl: row.web_url,
    isCancelled: row.is_cancelled,
    sourceUpdatedAt: row.source_updated_at,
  };
}

function override(row: OverrideAdminRow): ClassOccurrenceOverride {
  return {
    id: row.id,
    occurrenceKey: row.occurrence_key,
    sourceEventId: row.source_event_id,
    course: row.course,
    action: row.action,
    status: row.status,
    original: row.original,
    proposed: row.proposed,
    reason: row.reason,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    restoredAt: row.restored_at,
  };
}

async function safeQuery<T extends object>(fn: () => Promise<T[]>): Promise<T[]> {
  try {
    return await fn();
  } catch {
    return [];
  }
}

export async function getBulletinAdminData() {
  const sql = getSql();
  const now = new Date().toISOString();
  const [items, events, overrides, connection] = await Promise.all([
    safeQuery<BulletinAdminRow>(() =>
      sql`select * from bulletin_items order by updated_at desc limit 100`
    ),
    safeQuery<OutlookAdminRow>(() =>
      sql`select * from outlook_events where ends_at >= ${now} order by starts_at asc limit 60`
    ),
    safeQuery<OverrideAdminRow>(() =>
      sql`select * from class_occurrence_overrides order by updated_at desc limit 60`
    ),
    getOutlookConnectionHealth(),
  ]);
  const mappedItems = items.map(item);
  const responses = await Promise.all(
    mappedItems
      .filter((entry) => entry.rsvpEnabled)
      .map(async (entry) => [entry.id, await getRsvpNames(entry.id)] as const)
  );
  return {
    items: mappedItems,
    outlookEvents: events.map(outlook),
    overrides: overrides.map(override),
    connection,
    rsvpNames: Object.fromEntries(responses),
  };
}

export async function getBulletinAdminItem(id: string) {
  const sql = getSql();
  const rows = await safeQuery<BulletinAdminRow>(() =>
    sql`select * from bulletin_items where id = ${id} limit 1`
  );
  return rows[0] ? item(rows[0]) : null;
}

export async function saveBulletinItem(args: {
  id: string;
  kind: BulletinKind;
  title: string;
  body: string;
  course: string | null;
  startsAt: string | null;
  endsAt: string | null;
  location: string | null;
  meetingUrl: string | null;
  sourceUrl: string | null;
  pinned: boolean;
  urgent: boolean;
  rsvpEnabled: boolean;
  expiresAt: string | null;
  status: "draft" | "published";
  sourceExternalId?: string | null;
  actor: { id: string; name: string };
}): Promise<void> {
  const sql = getSql();
  const now = new Date().toISOString();
  const publishedAt = args.status === "published" ? now : null;
  await sql`
    insert into bulletin_items (
      id, kind, source, source_external_id, status, title, body, course,
      starts_at, ends_at, location, meeting_url, source_url,
      pinned, urgent, rsvp_enabled, expires_at, published_at,
      created_by, created_by_name, updated_at
    )
    values (
      ${args.id}, ${args.kind}, 'admin', ${args.sourceExternalId ?? null}, ${args.status},
      ${args.title}, ${args.body}, ${args.course},
      ${args.startsAt}, ${args.endsAt}, ${args.location}, ${args.meetingUrl}, ${args.sourceUrl},
      ${args.pinned}, ${args.urgent}, ${args.rsvpEnabled}, ${args.expiresAt}, ${publishedAt},
      ${args.actor.id}, ${args.actor.name}, ${now}
    )
    on conflict (id) do update set
      kind = excluded.kind,
      source = excluded.source,
      source_external_id = excluded.source_external_id,
      status = excluded.status,
      title = excluded.title,
      body = excluded.body,
      course = excluded.course,
      starts_at = excluded.starts_at,
      ends_at = excluded.ends_at,
      location = excluded.location,
      meeting_url = excluded.meeting_url,
      source_url = excluded.source_url,
      pinned = excluded.pinned,
      urgent = excluded.urgent,
      rsvp_enabled = excluded.rsvp_enabled,
      expires_at = excluded.expires_at,
      published_at = excluded.published_at,
      created_by = excluded.created_by,
      created_by_name = excluded.created_by_name,
      updated_at = excluded.updated_at
  `;
}

export async function patchBulletinItem(
  id: string,
  values: Record<string, unknown>
) {
  const sql = getSql();
  const patch = { ...values, updated_at: new Date().toISOString() };
  await sql`
    update bulletin_items set ${sql(patch)} where id = ${id}
  `;
}

export async function getOutlookEvent(externalId: string) {
  const sql = getSql();
  const rows = await safeQuery<OutlookAdminRow>(() =>
    sql`select * from outlook_events where external_id = ${externalId} limit 1`
  );
  return rows[0] ? outlook(rows[0]) : null;
}

export async function getOccurrenceOverride(id: string) {
  const sql = getSql();
  const rows = await safeQuery<OverrideAdminRow>(() =>
    sql`select * from class_occurrence_overrides where id = ${id} limit 1`
  );
  return rows[0] ? override(rows[0]) : null;
}

export async function getOverrideForSourceEvent(externalId: string) {
  const sql = getSql();
  const rows = await safeQuery<OverrideAdminRow>(() =>
    sql`select * from class_occurrence_overrides where source_event_id = ${externalId} order by updated_at desc limit 1`
  );
  return rows[0] ? override(rows[0]) : null;
}

export async function saveOccurrenceOverride(
  entry: ClassOccurrenceOverride
): Promise<void> {
  const sql = getSql();
  await sql`
    insert into class_occurrence_overrides (
      id, occurrence_key, source_event_id, course, action, status,
      original, proposed, reason, created_by, created_by_name,
      created_at, updated_at, restored_at
    )
    values (
      ${entry.id}, ${entry.occurrenceKey}, ${entry.sourceEventId}, ${entry.course},
      ${entry.action}, ${entry.status},
      ${sql.json(entry.original as never)}, ${sql.json(entry.proposed as never)},
      ${entry.reason}, ${entry.createdBy}, ${entry.createdByName},
      ${entry.createdAt}, ${entry.updatedAt}, ${entry.restoredAt}
    )
    on conflict (occurrence_key) do update set
      id = excluded.id,
      source_event_id = excluded.source_event_id,
      course = excluded.course,
      action = excluded.action,
      status = excluded.status,
      original = excluded.original,
      proposed = excluded.proposed,
      reason = excluded.reason,
      created_by = excluded.created_by,
      created_by_name = excluded.created_by_name,
      updated_at = excluded.updated_at,
      restored_at = excluded.restored_at
  `;
}

export async function restoreOccurrenceOverride(id: string): Promise<void> {
  const sql = getSql();
  const now = new Date().toISOString();
  await sql`
    update class_occurrence_overrides
    set status = 'restored', restored_at = ${now}, updated_at = ${now}
    where id = ${id}
  `;
  await sql`
    update bulletin_items
    set status = 'archived', updated_at = ${now}
    where source_external_id = ${id}
  `;
}
