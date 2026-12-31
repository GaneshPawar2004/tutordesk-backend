-- Kaksha database schema. Runs on every start; every statement is idempotent.

create or replace function touch_updated_at() returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

-- One teacher's organisation. Every other row belongs to an institute.
create table if not exists institutes (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  owner_id uuid,
  trial_ends_at timestamptz not null,
  staff_login_limit integer not null default 0 check (staff_login_limit >= 0),
  referred_by_mobile text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Owner (admin) or staff login.
create table if not exists users (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  role text not null check (role in ('owner', 'staff')),
  name text not null,
  email text not null,
  mobile text, -- owner's login mobile (unique when set)
  password_hash text not null,
  email_verified boolean not null default false,
  token_version integer not null default 0, -- bumped on password reset so older tokens stop working
  subject text not null default '',
  phone text not null default '',
  salary double precision check (salary >= 0),
  can_access_fees boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint users_email_key unique (email)
);
create unique index if not exists users_mobile_key on users (mobile) where mobile <> '';
create index if not exists users_institute_idx on users (institute_id);

do $$ begin
  alter table institutes add constraint institutes_owner_fk
    foreign key (owner_id) references users (id) on delete set null;
exception when duplicate_object then null;
end $$;

-- One pending email OTP per (email, purpose).
create table if not exists otps (
  email text not null,
  purpose text not null check (purpose in ('signup', 'reset')),
  code_hash text not null,
  attempts integer not null default 0,
  sent_at timestamptz not null default now(),
  expires_at timestamptz not null,
  primary key (email, purpose)
);

create table if not exists classes (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  name text not null,
  name_key text not null, -- lowercase name for uniqueness
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint classes_name_key unique (institute_id, name_key)
);

create table if not exists students (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  class_id uuid not null references classes (id) on delete cascade,
  name text not null,
  father_name text not null default '',
  contact text not null default '',
  parent_mobile text not null default '',
  roll_no text not null default '',
  email text not null default '',
  date_of_birth timestamptz,
  total_fees double precision not null default 0 check (total_fees >= 0),
  fees_paid double precision not null default 0 check (fees_paid >= 0),
  fees_due_date timestamptz,
  disabled boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
-- Roll numbers are unique within a class (when given).
create unique index if not exists students_roll_key on students (class_id, roll_no) where roll_no <> '';
create index if not exists students_institute_idx on students (institute_id);
create index if not exists students_class_idx on students (class_id);

-- Attendance of one class on one day.
create table if not exists attendance (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  class_id uuid not null references classes (id) on delete cascade,
  date text not null check (date ~ '^\d{4}-\d{2}-\d{2}$'), -- YYYY-MM-DD
  marked_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint attendance_class_date_key unique (class_id, date)
);
create index if not exists attendance_institute_date_idx on attendance (institute_id, date);

create table if not exists attendance_records (
  attendance_id uuid not null references attendance (id) on delete cascade,
  student_id uuid not null references students (id) on delete cascade,
  position integer not null,
  status text not null check (status in ('present', 'absent', 'leave', 'others')),
  primary key (attendance_id, student_id)
);
create index if not exists attendance_records_student_idx on attendance_records (student_id);

-- A class test; per-student marks live in test_marks.
create table if not exists tests (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  class_id uuid not null references classes (id) on delete cascade,
  subject text not null,
  max_marks double precision not null check (max_marks > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists tests_class_idx on tests (class_id);

create table if not exists test_marks (
  test_id uuid not null references tests (id) on delete cascade,
  student_id uuid not null references students (id) on delete cascade,
  position integer not null,
  marks double precision check (marks >= 0), -- null = absent
  remarks text not null default '',
  skip boolean not null default false,
  primary key (test_id, student_id)
);
create index if not exists test_marks_student_idx on test_marks (student_id);

create table if not exists fee_payments (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  student_id uuid not null references students (id) on delete cascade,
  amount double precision not null check (amount > 0),
  note text not null default '',
  collected_by uuid references users (id) on delete set null,
  paid_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists fee_payments_student_idx on fee_payments (student_id);

create or replace trigger institutes_touch before update on institutes
  for each row execute function touch_updated_at();
create or replace trigger users_touch before update on users
  for each row execute function touch_updated_at();
create or replace trigger classes_touch before update on classes
  for each row execute function touch_updated_at();
create or replace trigger students_touch before update on students
  for each row execute function touch_updated_at();
create or replace trigger attendance_touch before update on attendance
  for each row execute function touch_updated_at();
create or replace trigger tests_touch before update on tests
  for each row execute function touch_updated_at();
create or replace trigger fee_payments_touch before update on fee_payments
  for each row execute function touch_updated_at();

-- ---- Access control (set from the admin page) ---------------------------------
-- trial: allowed until trial_ends_at; active: allowed until access_until (null = no end);
-- blocked: no access. Applies to the owner and all staff of the institute.
alter table institutes add column if not exists access_status text not null default 'trial';
alter table institutes add column if not exists access_until timestamptz;
do $$ begin
  alter table institutes add constraint institutes_access_status_check
    check (access_status in ('trial', 'active', 'blocked'));
exception when duplicate_object then null;
end $$;

-- ---- Student photos -------------------------------------------------------------
alter table students add column if not exists photo_updated_at timestamptz;

create table if not exists student_photos (
  student_id uuid primary key references students (id) on delete cascade,
  mime text not null,
  image bytea not null
);

-- ---- Parent SMS queue -----------------------------------------------------------
-- Every SMS the app sends from a teacher's SIM is recorded here first, so the admin
-- and staff see what is still unsent (e.g. a phone hit its daily SMS limit) and any
-- of them can send the rest from their own phone. A "batch" is one SEND TO ALL list.
create table if not exists sms_batches (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  class_id uuid references classes (id) on delete set null,
  kind text not null default 'other', -- absent | fees | marks | birthday | receipt | other
  title text not null,
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now()
);
create index if not exists sms_batches_institute_idx on sms_batches (institute_id, created_at);

create table if not exists sms_messages (
  id uuid primary key default gen_random_uuid(),
  batch_id uuid not null references sms_batches (id) on delete cascade,
  student_id uuid references students (id) on delete set null,
  position integer not null,
  name text not null,
  phone text not null,
  body text not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed', 'dismissed')),
  reason text,
  channel text, -- sms | whatsapp | sms_app
  claimed_by uuid references users (id) on delete set null,
  claimed_until timestamptz,
  sent_by uuid references users (id) on delete set null,
  sent_at timestamptz
);
create index if not exists sms_messages_batch_idx on sms_messages (batch_id, status);

-- ---- Attendance: versions and change history --------------------------------------
-- version: bumped on every save; a save based on an older version is refused, so two
-- teachers cannot silently overwrite each other.
alter table attendance add column if not exists version integer not null default 1;

-- One row per student whose saved status was changed later (who, when, from → to).
create table if not exists attendance_changes (
  id uuid primary key default gen_random_uuid(),
  attendance_id uuid not null references attendance (id) on delete cascade,
  student_id uuid not null references students (id) on delete cascade,
  old_status text not null,
  new_status text not null,
  changed_by uuid references users (id) on delete set null,
  changed_at timestamptz not null default now()
);
create index if not exists attendance_changes_attendance_idx on attendance_changes (attendance_id);

-- ---- SMS: one list per purpose, one message per student ---------------------------
-- dedupe_key, e.g. "absent:<class>:<date>", makes a second tap add only new students
-- instead of messaging everyone again.
alter table sms_batches add column if not exists dedupe_key text;
create unique index if not exists sms_batches_dedupe_key on sms_batches (institute_id, dedupe_key)
  where dedupe_key is not null;
create unique index if not exists sms_messages_student_key on sms_messages (batch_id, student_id)
  where student_id is not null;

-- ---- Fee payments: retry-safe -------------------------------------------------------
-- client_ref: id the app sends with a payment; a retry with the same id is not saved twice.
alter table fee_payments add column if not exists client_ref text;
create unique index if not exists fee_payments_client_ref on fee_payments (student_id, client_ref)
  where client_ref is not null;

-- ---- Institute details (receipts) and settings ----------------------------------
alter table institutes add column if not exists phone text not null default '';
alter table institutes add column if not exists address text not null default '';
-- Monthly fees system: students can have a monthly fee that accrues every month.
alter table institutes add column if not exists monthly_fees boolean not null default false;
-- Receipt numbers 1, 2, 3… per institute (taken when a payment is saved).
alter table institutes add column if not exists next_receipt_no integer not null default 1;
alter table institutes add column if not exists logo_updated_at timestamptz;

create table if not exists institute_logos (
  institute_id uuid primary key references institutes (id) on delete cascade,
  mime text not null,
  image bytea not null
);

-- ---- Monthly fees per student ----------------------------------------------------
-- Due = total_fees (one-time, e.g. admission) + monthly_fee × months since fee_start.
alter table students add column if not exists monthly_fee double precision not null default 0;
alter table students add column if not exists fee_start text; -- YYYY-MM (first billed month)
do $$ begin
  alter table students add constraint students_monthly_fee_check check (monthly_fee >= 0);
exception when duplicate_object then null;
end $$;

alter table fee_payments add column if not exists receipt_no integer;

-- ---- "Others" attendance with a reason --------------------------------------------
alter table attendance_records add column if not exists note text not null default '';

-- ---- Fingerprint machines: raw requests (test stage) -----------------------------
create table if not exists device_log (
  id bigserial primary key,
  at timestamptz not null default now(),
  sn text not null default '',
  method text not null,
  path text not null,
  query text not null default '',
  body text not null default '',
  ip text not null default ''
);
-- Fingerprint templates are biometric data: scrub any that reached the log.
update device_log set body = regexp_replace(body, 'TMP=[^\t\r\n]*', 'TMP=[removed]', 'g')
where body ~ 'TMP=[^\[]';

-- ---- Fingerprint machines: attendance ------------------------------------------
-- A machine (by serial number) belongs to one institute once the owner links it.
create table if not exists devices (
  sn text primary key,
  institute_id uuid not null references institutes (id) on delete cascade,
  -- How this firmware takes user commands: v2 "DATA USER …", v3 "DATA UPDATE USERINFO …".
  cmd_style text not null default 'v2' check (cmd_style in ('v2', 'v3')),
  last_seen_at timestamptz,
  users_count integer,
  fingers_count integer,
  created_at timestamptz not null default now()
);
create index if not exists devices_institute_idx on devices (institute_id);

-- User IDs known to exist on a machine (seen in punches or user uploads), so
-- Kaksha never gives a student an ID that already belongs to someone else there.
create table if not exists device_users (
  sn text not null references devices (sn) on delete cascade,
  pin text not null,
  primary key (sn, pin)
);

-- Commands waiting for a machine (it collects them every ~30 s).
create table if not exists device_commands (
  id bigserial primary key,
  sn text not null references devices (sn) on delete cascade,
  kind text not null check (kind in ('user', 'query_users')),
  pin text not null default '',
  name text not null default '',
  status text not null default 'pending' check (status in ('pending', 'sent', 'done', 'failed')),
  result text not null default '',
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  done_at timestamptz
);
create index if not exists device_commands_sn_idx on device_commands (sn, status, id);

-- Every punch once (machines resend after network trouble). Local India time.
create table if not exists punches (
  id bigserial primary key,
  institute_id uuid not null references institutes (id) on delete cascade,
  sn text not null,
  pin text not null,
  date text not null check (date ~ '^\d{4}-\d{2}-\d{2}$'),
  time text not null check (time ~ '^\d{2}:\d{2}:\d{2}$'),
  created_at timestamptz not null default now(),
  constraint punches_once unique (sn, pin, date, time)
);
create index if not exists punches_institute_date_idx on punches (institute_id, date);

-- Machine ID = the student's user ID on the machine. Copies of one student in
-- several classes share it, so one punch marks all their classes.
alter table students add column if not exists machine_id integer;
do $$ begin
  alter table students add constraint students_machine_id_check check (machine_id > 0);
exception when duplicate_object then null;
end $$;
create index if not exists students_machine_idx on students (institute_id, machine_id) where machine_id is not null;

-- Time (HH:MM, India) after which students of the class who did not punch are absent.
alter table classes add column if not exists cutoff_time text;
-- Parent SMS from fingerprint attendance: off | absent | present | both.
alter table institutes add column if not exists attendance_sms text not null default 'absent';
do $$ begin
  alter table institutes add constraint institutes_attendance_sms_check
    check (attendance_sms in ('off', 'absent', 'present', 'both'));
exception when duplicate_object then null;
end $$;

-- Who set a status: manual (teacher) | machine (punch) | auto (absent at cutoff).
alter table attendance_records add column if not exists source text not null default 'manual';
alter table attendance_records add column if not exists punched_at text; -- HH:MM of the first punch
-- The cutoff already marked this class and day absent (done once).
alter table attendance add column if not exists cutoff_done boolean not null default false;

-- ---- Fingerprint machines: who is on the machine --------------------------------
-- has_finger: the machine has a fingerprint for this ID (only yes/no is kept).
-- kaksha: Kaksha created/took over this ID; other IDs belong to people outside
-- Kaksha (e.g. an older app), so students must not be given them silently.
alter table device_users add column if not exists has_finger boolean not null default false;
alter table device_users add column if not exists kaksha boolean not null default false;
-- When the machine first reported all its users (Kaksha gives IDs only after this).
alter table devices add column if not exists users_reported_at timestamptz;
-- (A one-time backfill of has_finger from the setup log used to run here. It
-- inserted rows, so it brought back users deleted from the machine; removed.)
update devices d set users_reported_at = c.done_at from device_commands c
where c.sn = d.sn and c.kind = 'query_users' and c.status = 'done' and d.users_reported_at is null;
-- Commands can also delete a user from the machine (old users from another app).
alter table device_commands drop constraint if exists device_commands_kind_check;
alter table device_commands add constraint device_commands_kind_check
  check (kind in ('user', 'query_users', 'delete'));
-- Enrol events in the form "OPLOG 6\t<ID>\t<time>\t0…" (eSSL X2008) were read as ID 0.
delete from device_users where pin = '0';
-- Only marks users still known (never re-adds one deleted from the machine).
update device_users u set has_finger = true
from (
  select distinct l.sn, m[1] as pin from device_log l
    cross join lateral regexp_matches(l.body, 'OPLOG 6\t([0-9]+)\t[^\t]*\t0(\t|\n|$)', 'g') m
) e
where u.sn = e.sn and u.pin = e.pin and not u.has_finger;
-- In/out: punches from a class's out time on count as leaving (first one), and
-- the owner can have parents told when their child leaves.
alter table classes add column if not exists out_time text;
alter table attendance_records add column if not exists out_at text; -- HH:MM of the leaving punch
alter table institutes add column if not exists exit_sms boolean not null default false;
-- Teacher attendance: staff (and the owner) get a Machine ID too (from 9001).
alter table users add column if not exists machine_id integer;
create unique index if not exists users_machine_id_idx on users (institute_id, machine_id) where machine_id is not null;
-- Teachers without a Kaksha login (attendance only): name + Machine ID.
create table if not exists machine_staff (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  name text not null,
  machine_id integer,
  active boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists machine_staff_machine_id_idx on machine_staff (institute_id, machine_id) where machine_id is not null;
-- Teacher shifts: a teacher's timing (e.g. Morning 07:00–10:00 Mon–Sat). Punches
-- are matched to the nearest shift; after in_until with no In, and after
-- out_after with no Out, the teacher and the owner are notified.
-- person_id is a users.id or a machine_staff.id.
create table if not exists staff_shifts (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  person_id uuid not null,
  name text not null,
  start_time text not null check (start_time ~ '^\d{2}:\d{2}$'),
  end_time text not null check (end_time ~ '^\d{2}:\d{2}$'),
  in_until text not null check (in_until ~ '^\d{2}:\d{2}$'),
  out_after text not null check (out_after ~ '^\d{2}:\d{2}$'),
  days smallint[] not null default '{1,2,3,4,5,6}', -- 1 = Monday … 7 = Sunday
  created_at timestamptz not null default now()
);
create index if not exists staff_shifts_person_idx on staff_shifts (institute_id, person_id);
-- A teacher on leave (person_id) or a holiday for everyone (person_id null).
create table if not exists staff_leaves (
  id uuid primary key default gen_random_uuid(),
  institute_id uuid not null references institutes (id) on delete cascade,
  person_id uuid,
  date text not null check (date ~ '^\d{4}-\d{2}-\d{2}$'),
  created_at timestamptz not null default now()
);
create unique index if not exists staff_leaves_once on staff_leaves
  (institute_id, date, coalesce(person_id, '00000000-0000-0000-0000-000000000000'::uuid));
-- Shift alerts already sent (each once per shift and day).
create table if not exists staff_alerts (
  shift_id uuid not null references staff_shifts (id) on delete cascade,
  date text not null,
  kind text not null check (kind in ('no_in', 'no_out', 'late')),
  created_at timestamptz not null default now(),
  primary key (shift_id, date, kind)
);
alter table institutes add column if not exists notify_teacher boolean not null default true;
alter table institutes add column if not exists notify_owner boolean not null default true;
alter table institutes add column if not exists notify_late boolean not null default true;
-- Phones that get push notifications (Firebase Cloud Messaging tokens).
create table if not exists push_tokens (
  token text primary key,
  user_id uuid not null references users (id) on delete cascade,
  updated_at timestamptz not null default now()
);
create index if not exists push_tokens_user_idx on push_tokens (user_id);
-- Notifications a user got (also shown in the app's bell list).
create table if not exists notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users (id) on delete cascade,
  kind text not null,
  title text not null,
  body text not null,
  read boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists notifications_user_idx on notifications (user_id, created_at desc);
