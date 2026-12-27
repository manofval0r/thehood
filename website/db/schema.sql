-- Portable PostgreSQL schema for Cybersecurity 300L (thehood).
-- Consolidated from website/supabase/migrations/ with Supabase-specific
-- roles, pg_cron/pg_net, and vault dependencies removed.
-- Safe to run repeatedly (idempotent) on Neon, Docker Postgres, or any PG 15+.

create extension if not exists pgcrypto;

-- 1. Attendance & Roster
create table if not exists public.attendance (
  course       text        not null,
  session_date date        not null,
  matric       text        not null,
  fill         numeric(3,2) check (fill is null or (fill >= 0 and fill <= 1)),
  excused      boolean     not null default false,
  marked_by    text,
  marked_at    timestamptz not null default now(),
  primary key (course, session_date, matric),
  constraint attendance_excused_exclusive
    check (not (excused and fill is not null))
);

create table if not exists public.roster (
  matric   text        not null,
  name     text        not null,
  course   text        not null,
  added_at timestamptz not null default now(),
  primary key (course, matric)
);

create index if not exists roster_course_idx on public.roster (course);
create index if not exists roster_matric_idx on public.roster (matric);

create table if not exists public.attendance_log (
  id           bigint generated always as identity primary key,
  course       text        not null,
  session_date date        not null,
  matric       text        not null,
  old_fill     numeric(3,2),
  old_excused  boolean,
  new_fill     numeric(3,2),
  new_excused  boolean,
  changed_at   timestamptz not null default now(),
  changed_by   text
);

create index if not exists attendance_log_course_date_idx
  on public.attendance_log (course, session_date);

create or replace function public.set_attendance(
  p_course       text,
  p_session_date date,
  p_matric       text,
  p_fill         numeric,
  p_excused      boolean,
  p_marked_by    text
) returns void
language plpgsql
as $$
declare
  v_old_fill    numeric;
  v_old_excused boolean;
begin
  select a.fill, a.excused
    into v_old_fill, v_old_excused
    from public.attendance a
   where a.course = p_course
     and a.session_date = p_session_date
     and a.matric = p_matric;

  insert into public.attendance
    (course, session_date, matric, fill, excused, marked_by, marked_at)
  values
    (p_course, p_session_date, p_matric, p_fill, p_excused, p_marked_by, now())
  on conflict (course, session_date, matric) do update
    set fill      = excluded.fill,
        excused   = excluded.excused,
        marked_by = excluded.marked_by,
        marked_at = now();

  insert into public.attendance_log
    (course, session_date, matric, old_fill, old_excused, new_fill, new_excused, changed_by)
  values
    (p_course, p_session_date, p_matric, v_old_fill, v_old_excused, p_fill, p_excused, p_marked_by);
end;
$$;

create or replace function public.set_attendance_bulk(
  p_course       text,
  p_session_date date,
  p_matric       text[],
  p_fill         numeric,
  p_excused      boolean,
  p_marked_by    text
) returns void
language plpgsql
as $$
declare
  v_old_fill    numeric;
  v_old_excused boolean;
  v_matric      text;
begin
  foreach v_matric in array p_matric loop
    select a.fill, a.excused
      into v_old_fill, v_old_excused
      from public.attendance a
     where a.course = p_course
       and a.session_date = p_session_date
       and a.matric = v_matric;

    insert into public.attendance
      (course, session_date, matric, fill, excused, marked_by, marked_at)
    values
      (p_course, p_session_date, v_matric, p_fill, p_excused, p_marked_by, now())
    on conflict (course, session_date, matric) do update
      set fill      = excluded.fill,
          excused   = excluded.excused,
          marked_by = excluded.marked_by,
          marked_at = now();

    insert into public.attendance_log
      (course, session_date, matric, old_fill, old_excused, new_fill, new_excused, changed_by)
    values
      (p_course, p_session_date, v_matric, v_old_fill, v_old_excused, p_fill, p_excused, p_marked_by);
  end loop;
end;
$$;

-- 2. Config & Timetable Breaks
create table if not exists public.app_config (
  key   text primary key,
  value text not null
);

create table if not exists public.session_breaks (
  course     text        not null,
  day_index  integer     not null,
  start_min  integer     not null,
  break_min  integer     not null default 10 check (break_min >= 0 and break_min <= 30),
  updated_by text,
  updated_at timestamptz not null default now(),
  primary key (course, day_index, start_min)
);

-- 3. Staff & Audit
create table if not exists public.staff (
  id                 text        primary key,
  name               text        not null,
  email              text,
  secret_hash        text,
  active             boolean     not null default true,
  created_at         timestamptz not null default now(),
  last_seen_at       timestamptz,
  role               text        not null default 'admin' check (role in ('super', 'admin')),
  status             text        not null default 'active' check (status in ('pending', 'active', 'revoked', 'rejected')),
  permissions        text[]      not null default '{}',
  added_by           text,
  added_by_name      text,
  code_cipher        text,
  code_visible_until timestamptz,
  reviewed_by        text,
  reviewed_at        timestamptz,
  revoked_at         timestamptz,
  revoked_reason     text
);

create index if not exists staff_name_idx on public.staff (lower(name));

create or replace function public.staff_sync_active() returns trigger
language plpgsql as $$
begin
  new.active := (new.status = 'active');
  return new;
end;
$$;

drop trigger if exists staff_sync_active on public.staff;
create trigger staff_sync_active
  before insert or update of status on public.staff
  for each row execute function public.staff_sync_active();

create table if not exists public.staff_audit (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    text,
  actor_name  text        not null,
  action      text        not null,
  target_id   text,
  target_name text,
  detail      text
);

create index if not exists staff_audit_at_idx on public.staff_audit (at desc);

-- 4. Notifications, Push & Announcements
create table if not exists public.notification_prefs (
  device_id   text        primary key,
  kinds       text[]      not null default '{}',
  courses     text[]      not null default '{}',
  quiet_from  text        not null default '22:00',
  quiet_to    text        not null default '06:00',
  tz          text        not null default 'Africa/Lagos',
  digest_mode boolean     not null default false,
  updated_at  timestamptz not null default now()
);

create table if not exists public.push_subscriptions (
  id           uuid        primary key default gen_random_uuid(),
  device_id    text        not null,
  endpoint     text        unique not null,
  p256dh       text        not null,
  auth         text        not null,
  user_agent   text,
  last_seen_at timestamptz not null default now(),
  created_at   timestamptz not null default now()
);

create index if not exists push_subscriptions_device_idx
  on public.push_subscriptions (device_id);

create table if not exists public.notifications_sent (
  id         bigint generated always as identity primary key,
  dedupe_key text        unique not null,
  kind       text        not null,
  title      text        not null,
  body       text,
  course     text,
  sent_at    timestamptz not null default now()
);

create index if not exists notifications_sent_at_idx
  on public.notifications_sent (sent_at desc);

create table if not exists public.system_health (
  key        text        primary key,
  ok         boolean     not null,
  detail     text,
  checked_at timestamptz not null default now()
);

create table if not exists public.announcements (
  id              text        primary key,
  title           text        not null,
  body            text        not null,
  kind            text        not null,
  course          text,
  href            text,
  urgent          boolean     not null default false,
  needs_ack       boolean     not null default false,
  status          text        not null default 'sent',
  scheduled_for   timestamptz,
  created_at      timestamptz not null default now(),
  created_by      text,
  created_by_name text,
  sent_at         timestamptz,
  sent_count      integer     not null default 0,
  skipped_count   integer     not null default 0,
  gone_count      integer     not null default 0,
  failed_count    integer     not null default 0
);

create index if not exists announcements_created_idx
  on public.announcements (created_at desc);
create index if not exists announcements_scheduled_idx
  on public.announcements (scheduled_for)
  where status = 'scheduled';

create table if not exists public.announcement_acks (
  announcement_id text        not null,
  device_id       text        not null,
  at              timestamptz not null default now(),
  primary key (announcement_id, device_id)
);

create index if not exists announcement_acks_device_idx
  on public.announcement_acks (device_id);

-- 5. Assessments
create table if not exists public.assessments (
  id          uuid        primary key default gen_random_uuid(),
  course_code text        not null,
  title       text        not null,
  type        text        not null check (type in ('exam', 'test', 'assignment')),
  due_at      timestamptz not null,
  student_id  text        not null,
  created_at  timestamptz default now(),
  updated_at  timestamptz default now()
);

create index if not exists assessments_student_id_idx on public.assessments (student_id);
create index if not exists assessments_due_at_idx on public.assessments (due_at);

create table if not exists public.assessment_reminders (
  id            uuid    primary key default gen_random_uuid(),
  assessment_id uuid    not null references public.assessments(id) on delete cascade,
  student_id    text    not null,
  offset_hours  int     not null,
  channel       text    not null default 'browser' check (channel in ('browser', 'email', 'both')),
  sent          boolean not null default false,
  sent_at       timestamptz
);

create index if not exists assessment_reminders_assessment_id_idx on public.assessment_reminders (assessment_id);
create index if not exists assessment_reminders_student_id_idx on public.assessment_reminders (student_id);

-- 6. Course Assignments
create table if not exists public.course_assignments (
  id                     uuid        primary key default gen_random_uuid(),
  course_code            text        not null,
  course_title           text        not null,
  title                  text        not null,
  type                   text        not null check (type in ('group', 'individual')),
  due_at                 timestamptz not null,
  submit_method          text        not null check (submit_method in ('email', 'presentation', 'inperson', 'other')),
  submit_detail          text        not null default '',
  notes                  text        not null default '',
  event_title            text        not null default '',
  event_at               timestamptz,
  notification_frequency text        not null default 'once' check (notification_frequency in ('once', 'daily', 'weekly', 'biweekly', 'monthly', 'custom')),
  done                   boolean     not null default false,
  custom_reminder_hours  int,
  share_token            text        unique,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);

create index if not exists course_assignments_course_code_idx on public.course_assignments (course_code);
create index if not exists course_assignments_due_at_idx on public.course_assignments (due_at);
create index if not exists course_assignments_done_idx on public.course_assignments (done);
create index if not exists course_assignments_custom_reminder_hours_idx on public.course_assignments (custom_reminder_hours);
create index if not exists course_assignments_share_token_idx on public.course_assignments (share_token) where share_token is not null;

create table if not exists public.course_assignment_resources (
  id            uuid primary key default gen_random_uuid(),
  assignment_id uuid not null references public.course_assignments(id) on delete cascade,
  type          text not null check (type in ('youtube', 'upload')),
  url           text not null,
  title         text not null default ''
);

create index if not exists course_assignment_resources_assignment_id_idx
  on public.course_assignment_resources (assignment_id);

create table if not exists public.course_assignment_reminders (
  id            uuid    primary key default gen_random_uuid(),
  assignment_id uuid    not null references public.course_assignments(id) on delete cascade,
  offset_hours  int     not null,
  sent          boolean not null default false,
  sent_at       timestamptz
);

create index if not exists course_assignment_reminders_assignment_id_idx
  on public.course_assignment_reminders (assignment_id);

-- 7. Campus Bulletin & Outlook Sync
create table if not exists public.bulletin_items (
  id                 text        primary key,
  kind               text        not null check (kind in ('class', 'alert', 'notice', 'event', 'deadline', 'resource')),
  source             text        not null check (source in ('admin', 'outlook', 'timetable', 'academic_calendar', 'assessment', 'resource')),
  status             text        not null default 'draft' check (status in ('draft', 'published', 'cancelled', 'archived')),
  title              text        not null,
  body               text        not null default '',
  course             text,
  starts_at          timestamptz,
  ends_at            timestamptz,
  location           text,
  meeting_url        text,
  source_url         text,
  source_external_id text,
  source_updated_at  timestamptz,
  pinned             boolean     not null default false,
  urgent             boolean     not null default false,
  rsvp_enabled       boolean     not null default false,
  expires_at         timestamptz,
  published_at       timestamptz,
  created_by         text,
  created_by_name    text,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint bulletin_time_order check (
    starts_at is null or ends_at is null or ends_at > starts_at
  )
);

create unique index if not exists bulletin_source_external_unique
  on public.bulletin_items (source, source_external_id)
  where source_external_id is not null;
create index if not exists bulletin_active_idx
  on public.bulletin_items (status, pinned desc, starts_at, published_at desc);
create index if not exists bulletin_expiry_idx
  on public.bulletin_items (expires_at)
  where status = 'published';

create table if not exists public.bulletin_rsvps (
  bulletin_id  text        not null references public.bulletin_items(id) on delete cascade,
  matric       text        not null,
  response     text        not null check (response in ('going', 'unsure', 'not_going')),
  responded_at timestamptz not null default now(),
  primary key (bulletin_id, matric)
);

create index if not exists bulletin_rsvps_matric_idx
  on public.bulletin_rsvps (matric, responded_at desc);

create table if not exists public.class_occurrence_overrides (
  id              text        primary key,
  occurrence_key  text        not null unique,
  source_event_id text,
  course          text        not null,
  action          text        not null check (action in ('cancel', 'change')),
  status          text        not null default 'active' check (status in ('active', 'restored')),
  original        jsonb       not null,
  proposed        jsonb       not null,
  reason          text        not null,
  created_by      text        not null,
  created_by_name text        not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  restored_at     timestamptz,
  restored_by     text
);

create index if not exists class_overrides_course_idx
  on public.class_occurrence_overrides (course, status, updated_at desc);

create table if not exists public.calendar_connections (
  provider                text        primary key check (provider in ('outlook')),
  refresh_token_cipher    text        not null,
  access_token_cipher     text,
  access_token_expires_at timestamptz,
  account_email           text,
  scopes                  text[]      not null default '{}',
  connected_by            text        not null,
  connected_by_name       text        not null,
  connected_at            timestamptz not null default now(),
  synced_at               timestamptz,
  sync_status             text        not null default 'pending' check (sync_status in ('pending', 'ok', 'error')),
  last_error              text,
  updated_at              timestamptz not null default now()
);

create table if not exists public.outlook_events (
  id                text        primary key,
  external_id       text        not null unique,
  subject           text        not null,
  body_preview      text        not null default '',
  course            text,
  starts_at         timestamptz not null,
  ends_at           timestamptz not null,
  location          text,
  join_url          text,
  web_url           text,
  is_cancelled      boolean     not null default false,
  source_updated_at timestamptz not null,
  synced_at         timestamptz not null default now(),
  constraint outlook_event_time_order check (ends_at > starts_at)
);

create index if not exists outlook_events_window_idx
  on public.outlook_events (starts_at, ends_at);
create index if not exists outlook_events_course_idx
  on public.outlook_events (course, starts_at);

-- 8. File Comments
create table if not exists public.file_comments (
  id              uuid        primary key default gen_random_uuid(),
  file_id         text        not null,
  file_kind       text        not null check (file_kind in ('pdf','slides','text','csv','json','email','image')),
  target_type     text        not null check (target_type in ('page','slide','cell','line','range')),
  target_selector jsonb       not null,
  body            text        not null,
  author_id       text,
  author_name     text,
  resolved        boolean     not null default false,
  resolved_at     timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create index if not exists file_comments_file_idx on public.file_comments (file_id, file_kind);
create index if not exists file_comments_resolved_idx on public.file_comments (resolved);
create index if not exists file_comments_created_idx on public.file_comments (created_at desc);

create table if not exists public.file_comment_replies (
  id          uuid        primary key default gen_random_uuid(),
  comment_id  uuid        not null references public.file_comments(id) on delete cascade,
  author_id   text,
  author_name text,
  body        text        not null,
  created_at  timestamptz not null default now()
);

create index if not exists file_comment_replies_comment_idx
  on public.file_comment_replies (comment_id, created_at);
