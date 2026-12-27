import "server-only";

import { getSql } from "@/lib/db";
import type {
  Assignment,
  AssignmentResource,
  AssignmentReminder,
} from "@/lib/assignments";

export interface CreateAssignmentArgs {
  courseCode: string;
  courseTitle: string;
  title: string;
  type: "group" | "individual";
  dueAt: string; // ISO string
  submitMethod: "email" | "presentation" | "inperson" | "other";
  submitDetail: string;
  notes: string;
  eventTitle: string;
  eventAt: string | null;
  notificationFrequency: "once" | "daily" | "weekly" | "biweekly" | "monthly" | "custom";
  customReminderHours: number | null;
  resources: { type: "youtube" | "upload"; url: string; title: string }[];
  reminders: { offset_hours: number }[];
}

export interface UpdateAssignmentArgs {
  title?: string;
  type?: "group" | "individual";
  dueAt?: string;
  submitMethod?: "email" | "presentation" | "inperson" | "other";
  submitDetail?: string;
  notes?: string;
  eventTitle?: string;
  eventAt?: string | null;
  notificationFrequency?: "once" | "daily" | "weekly" | "biweekly" | "monthly" | "custom";
  customReminderHours?: number | null;
  resources?: { type: "youtube" | "upload"; url: string; title: string }[] | null;
  reminders?: { offset_hours: number }[] | null;
  done?: boolean;
}

/* --------------------------------------------------------------- reading */

/**
 * Attach each assignment's resources and reminders to it.
 *
 * One batched query per child table, grouped in memory. The alternative —
 * a query per assignment per child table — turns a page of a hundred
 * assignments into two hundred round trips. The client renders
 * `resources.length` unguarded, so the arrays must always exist.
 */
async function hydrate(rows: Assignment[]): Promise<Assignment[]> {
  if (rows.length === 0) return rows;

  const ids = rows
    .map((r) => r.id.replace(/[^0-9a-fA-F-]/g, ""))
    .filter(Boolean);
  if (ids.length === 0) {
    return rows.map((r) => ({ ...r, resources: [], reminders: [] }));
  }

  const sql = getSql();
  const [resources, reminders] = await Promise.all([
    sql<AssignmentResource[]>`
      select * from course_assignment_resources
      where assignment_id = any(${ids}::uuid[])
      order by title asc
    `,
    sql<AssignmentReminder[]>`
      select * from course_assignment_reminders
      where assignment_id = any(${ids}::uuid[])
      order by offset_hours asc
    `,
  ]);

  const byAssignment = new Map<
    string,
    { resources: AssignmentResource[]; reminders: AssignmentReminder[] }
  >();
  for (const row of rows) {
    if (row.id) byAssignment.set(row.id, { resources: [], reminders: [] });
  }
  for (const res of resources ?? [])
    if (res.assignment_id) byAssignment.get(res.assignment_id)?.resources.push(res);
  for (const rem of reminders ?? [])
    if (rem.assignment_id) byAssignment.get(rem.assignment_id)?.reminders.push(rem);

  return rows.map((row) => ({ ...row, ...byAssignment.get(row.id)! }));
}

export async function getAssignments(): Promise<Assignment[]> {
  const sql = getSql();
  const rows = await sql<Assignment[]>`
    select * from course_assignments order by due_at asc
  `;
  return hydrate(rows);
}

export async function getAssignmentById(id: string): Promise<Assignment | null> {
  const sql = getSql();
  const rows = await sql<Assignment[]>`
    select * from course_assignments where id = ${id} limit 1
  `;
  const hydrated = await hydrate(rows);
  return hydrated[0] ?? null;
}

export async function getAssignmentResources(
  assignmentId: string
): Promise<AssignmentResource[]> {
  const sql = getSql();
  return sql<AssignmentResource[]>`
    select * from course_assignment_resources
    where assignment_id = ${assignmentId}
    order by title asc
  `;
}

export async function getAssignmentReminders(
  assignmentId: string
): Promise<AssignmentReminder[]> {
  const sql = getSql();
  return sql<AssignmentReminder[]>`
    select * from course_assignment_reminders
    where assignment_id = ${assignmentId}
    order by offset_hours asc
  `;
}

/* -------------------------------------------------------------- writing */

export async function createAssignment(args: CreateAssignmentArgs) {
  const sql = getSql();
  const created = await sql<Assignment[]>`
    insert into course_assignments (
      course_code, course_title, title, type, due_at,
      submit_method, submit_detail, notes, event_title, event_at,
      notification_frequency, custom_reminder_hours, done
    )
    values (
      ${args.courseCode}, ${args.courseTitle}, ${args.title}, ${args.type}, ${args.dueAt},
      ${args.submitMethod}, ${args.submitDetail}, ${args.notes}, ${args.eventTitle}, ${args.eventAt},
      ${args.notificationFrequency}, ${args.customReminderHours}, ${false}
    )
    returning *
  `;

  const assignment = created[0];

  if (args.resources.length > 0) {
    const resRows = args.resources.map((r) => ({
      assignment_id: assignment.id,
      type: r.type,
      url: r.url,
      title: r.title,
    }));
    await sql`
      insert into course_assignment_resources ${sql(resRows, "assignment_id", "type", "url", "title")}
    `;
  }

  if (args.reminders.length > 0) {
    const remRows = args.reminders.map((r) => ({
      assignment_id: assignment.id,
      offset_hours: r.offset_hours,
    }));
    await sql`
      insert into course_assignment_reminders ${sql(remRows, "assignment_id", "offset_hours")}
    `;
  }

  return assignment;
}

export async function updateAssignment(id: string, args: UpdateAssignmentArgs) {
  const sql = getSql();
  const patch: Record<string, unknown> = {};
  if (args.title !== undefined) patch.title = args.title;
  if (args.type !== undefined) patch.type = args.type;
  if (args.dueAt !== undefined) patch.due_at = args.dueAt;
  if (args.submitMethod !== undefined) patch.submit_method = args.submitMethod;
  if (args.submitDetail !== undefined) patch.submit_detail = args.submitDetail;
  if (args.notes !== undefined) patch.notes = args.notes;
  if (args.eventTitle !== undefined) patch.event_title = args.eventTitle;
  if (args.eventAt !== undefined) patch.event_at = args.eventAt;
  if (args.notificationFrequency !== undefined)
    patch.notification_frequency = args.notificationFrequency;
  if (args.customReminderHours !== undefined)
    patch.custom_reminder_hours = args.customReminderHours;
  if (args.done !== undefined) patch.done = args.done;
  if (Object.keys(patch).length > 0) {
    patch.updated_at = new Date().toISOString();
    await sql`
      update course_assignments set ${sql(patch)} where id = ${id}
    `;
  }

  if (args.resources !== undefined) {
    await sql`delete from course_assignment_resources where assignment_id = ${id}`;
    if (args.resources && args.resources.length > 0) {
      const resRows = args.resources.map((r) => ({
        assignment_id: id,
        type: r.type,
        url: r.url,
        title: r.title,
      }));
      await sql`
        insert into course_assignment_resources ${sql(resRows, "assignment_id", "type", "url", "title")}
      `;
    }
  }

  if (args.reminders !== undefined) {
    await sql`delete from course_assignment_reminders where assignment_id = ${id}`;
    if (args.reminders && args.reminders.length > 0) {
      const remRows = args.reminders.map((r) => ({
        assignment_id: id,
        offset_hours: r.offset_hours,
      }));
      await sql`
        insert into course_assignment_reminders ${sql(remRows, "assignment_id", "offset_hours")}
      `;
    }
  }
}

export async function deleteAssignment(id: string): Promise<void> {
  const sql = getSql();
  await sql`delete from course_assignments where id = ${id}`;
}

/** Mark an assignment as done, or back to pending. */
export async function markAssignmentDone(
  id: string,
  done: boolean
): Promise<void> {
  const sql = getSql();
  await sql`update course_assignments set done = ${done} where id = ${id}`;
}

/** Generate (or regenerate) a share token for an assignment, returning the public URL. */
export async function generateShareToken(id: string): Promise<string> {
  const token = crypto.randomUUID();
  const sql = getSql();
  await sql`update course_assignments set share_token = ${token} where id = ${id}`;
  return `${window.location.origin}/assignments/${id}?share=${token}`;
}

/** Get an assignment by its share token (public access). */
export async function getAssignmentByShareToken(
  token: string
): Promise<Assignment | null> {
  const sql = getSql();
  const rows = await sql<Assignment[]>`
    select * from course_assignments where share_token = ${token} limit 1
  `;
  const hydrated = await hydrate(rows);
  return hydrated[0] ?? null;
}
