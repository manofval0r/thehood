import "server-only";

import { cacheLife, cacheTag, updateTag } from "next/cache";
import { getSql } from "@/lib/db";
import { KINDS, type NotificationKind } from "@/lib/notification-kinds";

/**
 * What the site sends at all.
 *
 * A reader chooses what they want to be told about, in the bell. This is
 * the other half: what the site is allowed to tell anybody. It is for the
 * case where a kind is wrong for a while, because the timetable changed or
 * the calendar is being rebuilt, and turning it off for everybody is
 * better than turning it off for a hundred people one at a time.
 *
 * The kinds that are on are not written down. Only the ones that are off
 * are, so a kind that is added to the code later starts on, which is the
 * right way round: a new kind nobody has looked at yet should not be
 * switched off by an old setting.
 *
 * A message a super admin sends by hand is not affected. The point of
 * those is that they are not a kind anybody can mute.
 */

const KEY = "notification_kinds_off";

/** The kinds that are switched off, for everybody. */
export async function getDisabledKinds(): Promise<NotificationKind[]> {
  "use cache";
  cacheLife("hours");
  cacheTag("notification-settings");

  try {
    const sql = getSql();
    const rows = await sql<{ value: string }[]>`
      select value from app_config where key = ${KEY} limit 1
    `;
    const raw = rows[0]?.value;
    if (!raw) return [];
    const parsed = JSON.parse(raw) as string[];
    return parsed.filter((k): k is NotificationKind =>
      (KINDS as string[]).includes(k)
    );
  } catch {
    // A settings row that cannot be read is a settings row that is not
    // there, which means nothing is switched off.
    return [];
  }
}

/** Whether a kind is sent at all. */
export async function kindIsEnabled(
  kind: NotificationKind
): Promise<boolean> {
  const disabled = await getDisabledKinds();
  return !disabled.includes(kind);
}

/** Turn a kind on or off, for everybody. */
export async function setKindEnabled(
  kind: NotificationKind,
  enabled: boolean
): Promise<void> {
  const disabled = new Set(await getDisabledKinds());

  if (enabled) disabled.delete(kind);
  else disabled.add(kind);

  const sql = getSql();
  const val = JSON.stringify([...disabled]);
  await sql`
    insert into app_config (key, value)
    values (${KEY}, ${val})
    on conflict (key) do update set value = excluded.value
  `;

  updateTag("notification-settings");
}
