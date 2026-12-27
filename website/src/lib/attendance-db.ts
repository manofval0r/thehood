import "server-only";

import { getSql } from "@/lib/db";
import { lagosClock, lagosDay } from "@/lib/session-dates";

/** Whether the store is reachable at all. */
export { isConfigured } from "@/lib/db";

/**
 * The attendance store.
 *
 * The database is Supabase, reached over PostgREST with the service role key.
 * The service key is server-only: it is read from the environment here and
 * never leaves the server, so the attendance never reaches the client bundle.
 * The tables have row level security on and no policies, which means the anon
 * key cannot read them either, so the only way in is through this file.
 *
 * There is no SDK on purpose. The calls this needs are four endpoints and two
 * functions, and hand-written requests keep the dependency list short and the
 * request shape visible.
 */

export interface RosterStudent {
  matric: string;
  name: string;
  course: string;
}

export interface Mark {
  course: string;
  session_date: string;
  matric: string;
  /** 0 to 1, or null when the box has not been marked. */
  fill: number | null;
  excused: boolean;
  marked_by: string | null;
  marked_at: string | null;
}

/** Every student on the roll, for one course or for all of them. */
export async function getRoster(course?: string): Promise<RosterStudent[]> {
  const sql = getSql();
  if (course) {
    return sql<RosterStudent[]>`
      select matric, name, course from roster where course = ${course} order by name asc
    `;
  }
  return sql<RosterStudent[]>`
    select matric, name, course from roster order by course asc, name asc
  `;
}

/** The marks for a course on a set of session dates, keyed by matric. */
export async function getMarks(
  course: string,
  sessionDates: string[]
): Promise<Map<string, Mark>> {
  const out = new Map<string, Mark>();
  if (sessionDates.length === 0) return out;

  const sql = getSql();
  const rows = await sql<Mark[]>`
    select * from attendance
    where course = ${course} and session_date = any(${sessionDates}::date[])
  `;

  for (const row of rows) {
    out.set(`${row.session_date}|${row.matric}`, {
      ...row,
      fill: row.fill === null ? null : Number(row.fill),
    });
  }
  return out;
}

/**
 * Mark one box.
 *
 * `fill` is a level, not a boolean: null means nobody has marked it, 0 means
 * absent, and anything between is partial. Excused is a separate state, not a
 * flavour of absent.
 */
export async function setMark(args: {
  course: string;
  sessionDate: string;
  matric: string;
  fill: number | null;
  excused: boolean;
  markedBy: string;
}): Promise<void> {
  const sql = getSql();
  await sql`
    select set_attendance(
      ${args.course},
      ${args.sessionDate}::date,
      ${args.matric},
      ${args.fill},
      ${args.excused},
      ${args.markedBy}
    )
  `;
}

/** Mark a whole column at once, for "everyone present" or "clear this class". */
export async function setMarksBulk(args: {
  course: string;
  sessionDate: string;
  matrics: string[];
  fill: number | null;
  excused: boolean;
  markedBy: string;
}): Promise<void> {
  if (args.matrics?.length === 0) return;
  const sql = getSql();
  await sql`
    select set_attendance_bulk(
      ${args.course},
      ${args.sessionDate}::date,
      ${args.matrics}::text[],
      ${args.fill},
      ${args.excused},
      ${args.markedBy}
    )
  `;
}

/** Put students on the roll. Existing matrics keep their name. */
export async function addStudents(
  students: { matric: string; name: string; course: string }[]
): Promise<void> {
  if (students.length === 0) return;
  const sql = getSql();
  await sql`
    insert into roster ${sql(students, "matric", "name", "course")}
    on conflict (course, matric) do nothing
  `;
}

/** Take a student off the roll. Their marks stay, so the history survives. */
export async function removeStudent(matric: string): Promise<void> {
  const sql = getSql();
  await sql`delete from roster where matric = ${matric}`;
}

export interface Standing {
  /** Percentage of marked sessions attended, 0 to 100. */
  pct: number;
  /** Sessions that were actually marked. */
  marked: number;
  /** Sessions excused, which are not counted against anyone. */
  excused: number;
}

/**
 * How each student is doing across every session recorded for a course.
 *
 * Only sessions somebody actually marked count. A session with no entry is
 * not a session the student missed, it is a session nobody has got to, and
 * leaving it out of the denominator is what stops an unfinished week from
 * becoming a bad mark for the student.
 */
export async function getStanding(
  course: string
): Promise<Record<string, Standing>> {
  const sql = getSql();
  const rows = await sql<{ matric: string; fill: number | null; excused: boolean }[]>`
    select matric, fill, excused from attendance where course = ${course}
  `;

  const sums = new Map<string, number>();
  const out: Record<string, Standing> = {};

  for (const row of rows ?? []) {
    const entry =
      out[row.matric] ??
      (out[row.matric] = { pct: 0, marked: 0, excused: 0 });

    if (row.excused) {
      entry.excused += 1;
      continue;
    }
    if (row.fill === null) continue;

    entry.marked += 1;
    sums.set(row.matric, (sums.get(row.matric) ?? 0) + Number(row.fill));
  }

  for (const [matric, sum] of sums) {
    const entry = out[matric];
    if (entry && entry.marked > 0) {
      entry.pct = Math.round((sum / entry.marked) * 100);
    }
  }

  return out;
}

/** How much has been recorded for a course, for the overview. */
export async function getCourseSummary(
  course: string
): Promise<{ students: number; sessions: number; lastMarkedAt: string | null }> {
  const sql = getSql();
  const rows = await sql<{ session_date: string; marked_at: string | null }[]>`
    select session_date, marked_at from attendance where course = ${course}
  `;

  const dates = new Set<string>();
  let last: string | null = null;
  for (const row of rows ?? []) {
    dates.add(row.session_date);
    if (row.marked_at && (!last || row.marked_at > last)) last = row.marked_at;
  }

  const roster = await getRoster(course);
  return { students: roster.length, sessions: dates.size, lastMarkedAt: last };
}

/**
 * A summary for every course at once.
 *
 * One request rather than one per course. The overview reads this, and the
 * table is small enough that fetching the rows and counting them here is
 * cheaper than the round trips it replaces.
 */
export async function getAllSummaries(): Promise<
  Record<string, { sessions: number; lastMarkedAt: string | null }>
> {
  const sql = getSql();
  const rows = await sql<{ course: string; session_date: string; marked_at: string | null }[]>`
    select course, session_date, marked_at from attendance
  `;

  const dates = new Map<string, Set<string>>();
  const last = new Map<string, string>();

  for (const row of rows ?? []) {
    let set = dates.get(row.course);
    if (!set) {
      set = new Set<string>();
      dates.set(row.course, set);
    }
    set.add(row.session_date);
    if (row.marked_at && (!last.get(row.course) || row.marked_at > last.get(row.course)!)) {
      last.set(row.course, row.marked_at);
    }
  }

  const out: Record<string, { sessions: number; lastMarkedAt: string | null }> = {};
  for (const [course, set] of dates) {
    out[course] = { sessions: set.size, lastMarkedAt: last.get(course) ?? null };
  }
  return out;
}

/** The correction history for one course and date. */
export async function getHistory(
  course: string,
  sessionDate: string
): Promise<
  {
    matric: string;
    old_fill: number | null;
    new_fill: number | null;
    old_excused: boolean;
    new_excused: boolean;
    changed_at: string;
    changed_by: string | null;
  }[]
> {
  const sql = getSql();
  return sql<
    {
      matric: string;
      old_fill: number | null;
      new_fill: number | null;
      old_excused: boolean;
      new_excused: boolean;
      changed_at: string;
      changed_by: string | null;
    }[]
  >`
    select matric, old_fill, new_fill, old_excused, new_excused, changed_at, changed_by
    from attendance_log
    where course = ${course} and session_date = ${sessionDate}::date
    order by changed_at desc
    limit 50
  `;
}

export interface UnmarkedClass {
  /** yyyy-mm-dd */
  date: string;
  day: string;
  time: string;
  venue: string;
}

/**
 * The classes of a course that nobody has marked.
 *
 * A class counts as done when at least one mark exists for it, because a
 * lecturer who marks twenty of thirty people has marked the class. The ones
 * with no marks at all are the ones somebody needs to know about.
 *
 * This is computed for every course at once, because the classes are known
 * from the timetable and the only thing that needs asking is which of them
 * have no marks.
 */
export async function unmarkedClassesByCourse(
  days = 21
): Promise<Record<string, UnmarkedClass[]>> {
  const { classesInWindow } = await import("@/lib/notifications");

  const from = new Date(Date.now() - days * 86400000);
  const slots = classesInWindow(from, new Date());
  const out: Record<string, UnmarkedClass[]> = {};
  if (slots.length === 0) return out;

  const sql = getSql();
  const sinceDate = from.toISOString().slice(0, 10);
  const marked = await sql<{ course: string; session_date: string }[]>`
    select course, session_date from attendance where session_date >= ${sinceDate}::date
  `;
  const done = new Set(
    marked.map((m) => `${m.course}|${m.session_date}`)
  );

  for (const slot of slots) {
    // The date of a class, in the calendar it happens on for the people
    // attending it, which is Lagos.
    const iso = lagosDay(new Date(slot.start));
    if (done.has(`${slot.course}|${iso}`)) continue;

    const list = (out[slot.course] ??= []);
    list.push({
      date: iso,
      day: slot.day,
      time: lagosClock(new Date(slot.start)),
      venue: slot.venue,
    });
  }

  return out;
}

/** The classes of one course that nobody has marked. */
export async function unmarkedClasses(
  course: string,
  days = 21
): Promise<UnmarkedClass[]> {
  const all = await unmarkedClassesByCourse(days);
  return all[course] ?? [];
}

/**
 * The whole register for a course, as plain rows.
 *
 * A lecturer's actual need is a sheet: every student, every class, every
 * mark. This is that, in the order it is easiest to read.
 */
export async function registerFor(
  course: string
): Promise<
  { matric: string; name: string; date: string; fill: number | null; excused: boolean }[]
> {
  const sql = getSql();
  const [roster, marks] = await Promise.all([
    getRoster(course),
    sql<{ matric: string; session_date: string; fill: number | null; excused: boolean }[]>`
      select matric, session_date, fill, excused
      from attendance
      where course = ${course}
      order by session_date asc
    `,
  ]);

  const names = new Map(roster.map((r) => [r.matric, r.name]));

  return (marks ?? []).map((m) => ({
    matric: m.matric,
    name: names.get(m.matric) ?? m.matric,
    date: m.session_date,
    fill: m.fill === null ? null : Number(m.fill),
    excused: m.excused,
  }));
}
