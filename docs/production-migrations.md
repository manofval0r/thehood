# Production migration state

Recorded 2026-11-09, after the assignments + comments rollout. If you are
adding features that need new tables, apply the matching files from
`website/supabase/migrations/` to the production project (the one the site
reads, e.g. `ufxoqzabqdnrjwxvuaxs`) with `apply_migration` or the SQL editor.

Applied to production (all green, verified 2026-11-09):

- `course_assignments` — course_assignments, course_assignment_resources,
  course_assignment_reminders, RLS policies
- `assignment_done` — `done` column on course_assignments
- `assignment_share_and_reminders` — `custom_reminder_hours`, `share_token`
  (unique) for public share links; `notification_frequency` already covers
  once / daily / weekly / biweekly / monthly / custom
- `file_comments` — file_comments + file_comment_replies, RLS policies

Notes:

- The assignment subsystem uses the `assignment` notification kind for the
  reminder scheduler; `announceAssignments()` runs inside
  `/api/push/schedule`, which Vercel cron hits on its own schedule.
- Comments are readable by anyone, writable by signed-in staff and students;
  authors can edit/delete only their own (enforced in `/api/comments`).
- The `/assignments?share=<token>` flow is served client-side because the
  server-rendered searchParams boundary never resumed under cache components;
  see `AssignmentsClient.tsx`.
- `visitors do not need Supabase credentials; all access goes through
  server-side routes that use the service role key.

## Course storage moved to GitHub (2026-12-24)

The course file index, folders, video index, uploaded file bytes and video
thumbnails now live on the `storage` branch of `manofval0r/thehood`, not in
Supabase. The tables `files`, `course_folders` and `course_videos` are no
longer read or written by the site. Initialize or check the branch with
`node tools/migrate-files.js` from `website/` and set `GITHUB_STORAGE_TOKEN`
in Vercel Production and `website/.env.local`. See
`docs/STORAGE_CONFIG.md`.

Supabase is still required for staff sign-in, assignments, comments, the
bulletin, notifications and attendance. The production project
`ufxoqzabqdnrjwxvuaxs` is unreachable (DNS no longer resolves), so staff
sign-in and all Supabase-backed features stay down until that project is
restored or a replacement is connected. Course pages, viewers, search, file
counts and videos work from GitHub storage alone.

Applied 2026-12-24: the `storage` branch exists with empty
`index/files.json`, `index/folders.json` and `index/videos.json`;
`GITHUB_STORAGE_TOKEN` is set in Vercel `GITHUB_STORAGE_TOKEN` is set in Vercel Production (Preview reads fall back to
public raw URLs); production build `10wlj8cei` is Ready. Public course pages, viewers, search, bulletin,
timetable and tools return 200. Admin file APIs return 401 and `/api/updates`
returns 500 because the Supabase project is unreachable.

## Assignment creation — current and planned

**Now (2026-11):** creation is fully public. Anyone can set an assignment,
no sign-in, matching the old assessments page's openness. Abuse is handled
by moderation, not gates: every assignment carries an HMAC owner token
created at creation time from the assignment id and the server secret;
the browser stores it in localStorage and presents it on edits and
deletes, where the server recomputes and compares. Authors can edit and
delete only their own assignments; staff can always edit or delete. The
token is deterministic, not stored — no extra columns. The `/assignments`
list and card show management controls only to staff or to the browser
holding the matching token.

**Planned, not installed yet:** creation will require dropping a matric
number (with surname) before an assignment can be set — the same roster
verification used for comments. At the same time the site gains a
program switch between **Computer Science** and **Cybersecurity**; the
matric number and surname determine which program the student is signed
into, rather than every student landing in the Cybersecurity view. This
is not wired up today; the current open create flow stays until that
change is implemented.
