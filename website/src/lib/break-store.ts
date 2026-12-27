import "server-only";

import { cacheLife, cacheTag, updateTag } from "next/cache";
import { getSql } from "@/lib/db";
import { MAX_BREAK_MIN, type BreakSetting } from "@/lib/breaks";

/**
 * Where the breaks are kept.
 *
 * The timetable is in the code, because the published timetable does not
 * change from one term to the next. The breaks are in the database, because
 * they do: a lecturer decides, and nobody redeploys the site for it.
 */

interface BreakRow {
  course: string;
  day_index: number;
  start_min: number;
  break_min: number;
}

/**
 * Every session's break, for every course.
 *
 * A session that is not in the table has the default break, which is ten
 * minutes. The table only holds the ones somebody has changed.
 */
export async function getAllBreaks(): Promise<BreakSetting[]> {
  "use cache";
  cacheLife("hours");
  cacheTag("schedule");

  try {
    const sql = getSql();
    const rows = await sql<BreakRow[]>`
      select course, day_index, start_min, break_min
      from session_breaks
    `;
    return rows.map((r) => ({
      course: r.course,
      dayIndex: r.day_index,
      startMin: r.start_min,
      breakMin: r.break_min,
    }));
  } catch {
    return [];
  }
}

/**
 * Set the break in a session.
 *
 * Zero means the lecture runs straight through, and it is a real setting
 * rather than the absence of one, so it is written down rather than left out.
 */
export async function setBreak(args: {
  course: string;
  dayIndex: number;
  startMin: number;
  breakMin: number;
  by?: string;
}): Promise<void> {
  const breakMin = Math.max(
    0,
    Math.min(Math.round(args.breakMin), MAX_BREAK_MIN)
  );

  const sql = getSql();
  const now = new Date().toISOString();
  await sql`
    insert into session_breaks (course, day_index, start_min, break_min, updated_by, updated_at)
    values (${args.course}, ${args.dayIndex}, ${args.startMin}, ${breakMin}, ${args.by ?? null}, ${now})
    on conflict (course, day_index, start_min) do update
      set break_min = excluded.break_min,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
  `;

  updateTag("schedule");
}
