import "server-only";

import { getSql } from "@/lib/db";
import { currentStaff } from "@/lib/admin-session";
import { currentStudent } from "@/lib/student-session";

export interface CommentAuthor {
  id: string;
  name: string;
  kind: "staff" | "student";
}

export interface FileComment {
  id: string;
  file_id: string;
  file_kind: string;
  target_type: string;
  target_selector: unknown;
  body: string;
  author_id: string | null;
  author_name: string | null;
  resolved: boolean;
  resolved_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface FileCommentReply {
  id: string;
  comment_id: string;
  author_id: string | null;
  author_name: string | null;
  body: string;
  created_at: string;
}

/** Who is making the comment: staff session or student session. */
async function currentAuthor(): Promise<CommentAuthor | null> {
  const staff = await currentStaff();
  if (staff) {
    return {
      id: staff.id,
      name: staff.name,
      kind: "staff",
    };
  }
  const student = await currentStudent();
  if (student) {
    return {
      id: student.matric,
      name: student.name,
      kind: "student",
    };
  }
  return null;
}

export async function getFileComments(
  fileId: string,
  fileKind: string
): Promise<FileComment[]> {
  const sql = getSql();
  return sql<FileComment[]>`
    select * from file_comments
    where file_id = ${fileId} and file_kind = ${fileKind}
    order by created_at asc
  `;
}

export async function getCommentReplies(commentId: string): Promise<FileCommentReply[]> {
  const sql = getSql();
  return sql<FileCommentReply[]>`
    select * from file_comment_replies
    where comment_id = ${commentId}
    order by created_at asc
  `;
}

export interface CreateCommentArgs {
  fileId: string;
  fileKind: string;
  targetType: string;
  targetSelector: unknown;
  body: string;
}

export async function createComment(args: CreateCommentArgs) {
  const author = await currentAuthor();
  if (!author) {
    throw new Error("You must be signed in to comment.");
  }

  const sql = getSql();
  const created = await sql<FileComment[]>`
    insert into file_comments (file_id, file_kind, target_type, target_selector, body, author_id, author_name)
    values (${args.fileId}, ${args.fileKind}, ${args.targetType}, ${sql.json(args.targetSelector as never)}, ${args.body}, ${author.id}, ${author.name})
    returning *
  `;

  return created[0];
}

export interface CreateReplyArgs {
  commentId: string;
  body: string;
}

export interface CreateReplyArgs {
  commentId: string;
  body: string;
}

export async function createReply(args: CreateReplyArgs) {
  const author = await currentAuthor();
  if (!author) {
    throw new Error("You must be signed in to reply.");
  }

  const sql = getSql();
  const created = await sql<FileCommentReply[]>`
    insert into file_comment_replies (comment_id, author_id, author_name, body)
    values (${args.commentId}, ${author.id}, ${author.name}, ${args.body})
    returning *
  `;

  return created[0];
}

export interface UpdateCommentArgs {
  commentId: string;
  body: string;
}

export async function updateComment(args: UpdateCommentArgs) {
  const author = await currentAuthor();
  if (!author) {
    throw new Error("You must be signed in to edit a comment.");
  }

  const sql = getSql();
  const now = new Date().toISOString();
  await sql`
    update file_comments
    set body = ${args.body}, updated_at = ${now}
    where id = ${args.commentId} and author_id = ${author.id}
  `;
}

export async function deleteComment(commentId: string) {
  const author = await currentAuthor();
  if (!author) {
    throw new Error("You must be signed in to delete a comment.");
  }

  const sql = getSql();
  await sql`
    delete from file_comments
    where id = ${commentId} and author_id = ${author.id}
  `;
}

export interface ResolveCommentArgs {
  commentId: string;
  resolved: boolean;
}

export async function resolveComment(args: ResolveCommentArgs) {
  const author = await currentAuthor();
  if (!author) {
    throw new Error("You must be signed in to change a comment's state.");
  }

  const sql = getSql();
  const resolvedAt = args.resolved ? new Date().toISOString() : null;
  await sql`
    update file_comments
    set resolved = ${args.resolved}, resolved_at = ${resolvedAt}
    where id = ${args.commentId} and author_id = ${author.id}
  `;
}
