import "server-only";

import { getSql } from "@/lib/db";

import type { Assessment } from "@/lib/assessments";

export interface CreateAssessmentArgs {
  courseCode: string;
  title: string;
  type: AssessmentType;
  dueAt: string; // ISO string
  studentId: string;
  reminders?: { offset_hours: number; channel: string }[];
}

export type AssessmentType = "exam" | "test" | "assignment";

export interface AssessmentReminder {
  id: string;
  assessment_id: string;
  student_id: string;
  offset_hours: number;
  channel: "browser" | "email" | "both";
  sent: boolean;
  sent_at: string | null;
}

const DEFAULT_REMINDERS: { offset_hours: number; label: string }[] = [
  { offset_hours: 168, label: "1 week before" },
  { offset_hours: 24, label: "1 day before" },
  { offset_hours: 1, label: "1 hour before" },
];

export function defaultReminders() {
  return DEFAULT_REMINDERS;
}

/* --------------------------------------------------------------- reading */

export async function getAssessments(studentId?: string): Promise<Assessment[]> {
  const sql = getSql();
  if (studentId) {
    return sql<Assessment[]>`
      select * from assessments where student_id = ${studentId} order by due_at asc
    `;
  }
  return sql<Assessment[]>`
    select * from assessments order by due_at asc
  `;
}

export async function getAssessmentById(
  id: string
): Promise<Assessment | null> {
  const sql = getSql();
  const rows = await sql<Assessment[]>`
    select * from assessments where id = ${id} limit 1
  `;
  return rows[0] ?? null;
}

export async function getAssessmentReminders(
  assessmentId: string
): Promise<AssessmentReminder[]> {
  const sql = getSql();
  return sql<AssessmentReminder[]>`
    select * from assessment_reminders
    where assessment_id = ${assessmentId}
    order by offset_hours asc
  `;
}

/* -------------------------------------------------------------- writing */

export async function createAssessment(args: CreateAssessmentArgs) {
  const sql = getSql();
  const created = await sql<Assessment[]>`
    insert into assessments (course_code, title, type, due_at, student_id)
    values (${args.courseCode}, ${args.title}, ${args.type}, ${args.dueAt}, ${args.studentId})
    returning *
  `;

  const assessment = created[0];

  // Default reminders if none supplied.
  const reminders = args.reminders ?? DEFAULT_REMINDERS.map((r) => ({
    offset_hours: r.offset_hours,
    channel: "browser" as const,
  }));

  if (reminders.length > 0) {
    const rows = reminders.map((r) => ({
      assessment_id: assessment.id,
      student_id: args.studentId,
      offset_hours: r.offset_hours,
      channel: r.channel as "browser" | "email" | "both",
    }));
    await sql`
      insert into assessment_reminders ${sql(rows, "assessment_id", "student_id", "offset_hours", "channel")}
    `;
  }

  return assessment;
}

export interface UpdateAssessmentArgs {
  title?: string;
  type?: AssessmentType;
  dueAt?: string;
  reminders?: { offset_hours: number; channel: string }[] | null;
}

export async function updateAssessment(
  id: string,
  args: UpdateAssessmentArgs
) {
  const sql = getSql();
  const patch: Record<string, unknown> = {};
  if (args.title !== undefined) patch.title = args.title;
  if (args.type !== undefined) patch.type = args.type;
  if (args.dueAt !== undefined) patch.due_at = args.dueAt;
  if (Object.keys(patch).length > 0) {
    patch.updated_at = new Date().toISOString();
    await sql`
      update assessments set ${sql(patch)} where id = ${id}
    `;
  }

  // Replace reminders when supplied.
  if (args.reminders !== undefined) {
    await sql`delete from assessment_reminders where assessment_id = ${id}`;
    if (args.reminders && args.reminders.length > 0) {
      const assessment = await getAssessmentById(id);
      if (assessment) {
        const rows = args.reminders.map((r) => ({
          assessment_id: id,
          student_id: assessment.student_id,
          offset_hours: r.offset_hours,
          channel: r.channel as "browser" | "email" | "both",
        }));
        await sql`
          insert into assessment_reminders ${sql(rows, "assessment_id", "student_id", "offset_hours", "channel")}
        `;
      }
    }
  }
}

export async function deleteAssessment(id: string): Promise<void> {
  const sql = getSql();
  await sql`delete from assessments where id = ${id}`;
}
