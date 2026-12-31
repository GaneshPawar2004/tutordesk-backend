/**
 * Fingerprint attendance (eSSL / ZKTeco machines, see routes/iclock.js).
 *
 *  - A punch marks every active student with that Machine ID present for the
 *    day (copies of one student in several classes share the ID).
 *  - A teacher's own mark always wins: a punch never changes it.
 *  - At a class's cutoff time, students of the class who have no mark are
 *    marked absent ("auto") — but only if someone of that class punched that
 *    day, so holidays and days the class does not meet stay untouched, and
 *    only students with a finger enrolled (the others cannot punch yet; their
 *    teacher marks them).
 *  - A punch after the cutoff turns an auto-absent into present (late).
 *  - In/out: if a class has an out time, the first punch from that time on is
 *    the child leaving (out_at); earlier punches are arriving. Optional parent
 *    SMS on leaving (institutes.exit_sms).
 *  - A child in several classes with times (e.g. morning and evening): each
 *    punch goes to the class it is nearest to in time.
 *  - Parent SMS (institutes.attendance_sms) go to the Pending SMS queue; the
 *    app sends them from the teacher's SIM.
 */
const db = require('../db');
const { findOrCreateBatch, addMessages, dmy, expireOldSms } = require('./smsQueue');

const IST = 'Asia/Kolkata';

/** { date: 'YYYY-MM-DD', time: 'HH:MM' } in India time. */
function nowIST(now = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: IST,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(now)
      .map((x) => [x.type, x.value]),
  );
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}` };
}

/** "17:02" → "5:02 pm". */
function time12(hhmm) {
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`;
}

const absentKey = (classId, date) => `absent:${classId}:${date}`;
const presentKey = (date) => `present:${date}`;

const exitKey = (date) => `out:${date}`;

const absentText = (name, className, date) => `Dear Parent, ${name} (${className}) was absent on ${dmy(date)}.`;
const presentText = (name, className, date, hhmm) =>
  `Dear Parent, ${name} (${className}) reached at ${time12(hhmm)} on ${dmy(date)}.`;

const exitText = (name, className, date, hhmm) =>
  `Dear Parent, ${name} (${className}) left at ${time12(hhmm)} on ${dmy(date)}.`;

const sendsAbsent = (mode) => mode === 'absent' || mode === 'both';
const sendsPresent = (mode) => mode === 'present' || mode === 'both';

const phoneSql = "coalesce(nullif(st.parent_mobile, ''), st.contact)";

/** Machine punches older than this are stored but do not change attendance. */
const MAX_PAST_DAYS = 31;

const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/** ATTLOG body → [{ pin, date, time }]: "PIN \t YYYY-MM-DD HH:MM:SS \t …" per line. */
function parseAttlog(body) {
  const out = [];
  for (const line of String(body || '').split('\n')) {
    const m = /^\s*([0-9A-Za-z]{1,20})\t(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/.exec(line);
    if (m) out.push({ pin: m[1], date: m[2], time: m[3] });
  }
  return out;
}

/** User IDs in a user upload ("USER PIN=12\tName=…" or "PIN=12\tName=…" lines). */
function parseUserPins(body) {
  const pins = new Set();
  for (const line of String(body || '').split('\n')) {
    const m = /^\s*(?:USER\s+)?PIN=([0-9A-Za-z]{1,20})\b/.exec(line);
    if (m) pins.add(m[1]);
  }
  return [...pins];
}

/**
 * IDs that have a fingerprint, from a user upload: "FP PIN=12\tFID=6\t…Valid=1"
 * (the template itself is never kept) or an enrol event "OPLOG 6\t<admin>\t<time>\t12…".
 */
function parseFingerPins(body) {
  const pins = new Set();
  for (const line of String(body || '').split('\n')) {
    const fpm = /^\s*FP PIN=([0-9A-Za-z]{1,20})\t/.exec(line);
    if (fpm && /\bValid=1\b/.test(line)) pins.add(fpm[1]);
    // "OPLOG 6\t<a>\t<time>\t<b>…": the enrolled ID is <b> on some firmware and
    // <a> (with <b> = 0) on others, e.g. the eSSL X2008 sends "OPLOG 6\t164\t…\t0".
    const op = /^\s*OPLOG 6\t([0-9A-Za-z]{0,20})\t[^\t]*\t([0-9A-Za-z]{0,20})(?:\t|\s*$)/.exec(line);
    if (op) {
      const pin = op[2] && op[2] !== '0' ? op[2] : op[1];
      if (pin && pin !== '0') pins.add(pin);
    }
  }
  return [...pins];
}

/** Remembers that [pins] on machine [sn] have a fingerprint. */
async function rememberFingers(sn, pins) {
  if (!pins.length) return;
  await db.query(
    `insert into device_users (sn, pin, has_finger) select $1, unnest($2::text[]), true
     on conflict (sn, pin) do update set has_finger = true`,
    [sn, pins],
  );
}

/** Remembers that [pins] exist on machine [sn]. */
async function rememberPins(sn, pins) {
  if (!pins.length) return;
  await db.query(
    `insert into device_users (sn, pin) select $1, unnest($2::text[]) on conflict do nothing`,
    [sn, pins],
  );
}

/** Attendance doc of a class/day, created (version 0, no teacher) if missing. Inside a transaction. */
async function attendanceDoc(t, instituteId, classId, date) {
  const found = await t.one('select id from attendance where class_id = $1 and date = $2', [classId, date]);
  if (found) return found.id;
  const made = await t.one(
    `insert into attendance (institute_id, class_id, date, version) values ($1, $2, $3, 0)
     on conflict (class_id, date) do nothing returning id`,
    [instituteId, classId, date],
  );
  return made ? made.id : (await t.one('select id from attendance where class_id = $1 and date = $2', [classId, date])).id;
}

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/**
 * The student rows (one per class, same Machine ID) a punch at [hhmm] belongs
 * to. Classes with a cutoff or out time are told apart by time: the day is
 * split halfway between one class's end and the next class's start, and the
 * punch goes to the class whose part it falls in. Classes without times get
 * every punch (as before).
 */
function classesForPunch(students, hhmm) {
  const timed = students.filter((st) => st.cutoff_time || st.out_time);
  const untimed = students.filter((st) => !st.cutoff_time && !st.out_time);
  const groups = new Map();
  for (const st of timed) {
    const start = minutes(st.cutoff_time || st.out_time);
    const end = minutes(st.out_time || st.cutoff_time);
    const key = `${start}|${end}`;
    if (!groups.has(key)) groups.set(key, { start, end, rows: [] });
    groups.get(key).rows.push(st);
  }
  const sorted = [...groups.values()].sort((a, b) => a.start - b.start || a.end - b.end);
  if (sorted.length <= 1) return students;
  const t = minutes(hhmm);
  let pick = sorted[sorted.length - 1];
  for (let i = 0; i < sorted.length - 1; i++) {
    if (t < (Math.max(sorted[i].start, sorted[i].end) + sorted[i + 1].start) / 2) {
      pick = sorted[i];
      break;
    }
  }
  return [...pick.rows, ...untimed];
}

/** Dismisses a child's waiting absence SMS of a class/day (they came after all). Inside a transaction. */
async function dismissAbsentSms(t, instituteId, classId, date, studentId) {
  await t.query(
    `update sms_messages m set status = 'dismissed', claimed_by = null, claimed_until = null
     from sms_batches b
     where b.id = m.batch_id and b.institute_id = $1 and b.dedupe_key = $2
       and m.status in ('pending', 'failed') and m.student_id = $3`,
    [instituteId, absentKey(classId, date), studentId],
  );
}

/** Queues one parent SMS (present or leaving) for the first child in [rows] with a phone. */
async function queuePunchSms(instituteId, rows, { kind, title, key, text }) {
  const st = rows.find((x) => x.phone);
  if (!st) return;
  await db.tx(async (t) => {
    const batch = await findOrCreateBatch(t, { instituteId, classId: null, kind, title, key, userId: null });
    // Leaving: once per class row (morning and evening are two messages); present: once per child.
    const already =
      kind === 'out'
        ? await t.one('select 1 as x from sms_messages where batch_id = $1 and student_id = $2', [batch.id, st.id])
        : await t.one('select 1 as x from sms_messages where batch_id = $1 and phone = $2 and lower(name) = lower($3)', [
            batch.id,
            st.phone,
            st.name,
          ]);
    if (already) return;
    await addMessages(t, batch.id, [{ student: st.id, name: st.name, phone: st.phone, body: text(st) }]);
  });
}

/**
 * Applies one new punch. [live]: the punch is from today (stale punches
 * uploaded later still mark attendance, but send no "reached" SMS).
 */
async function applyPunch(instituteId, { pin, date, time }, live) {
  const machineId = Number(pin);
  if (!Number.isInteger(machineId) || machineId <= 0 || machineId > 2147483647) return;
  const all = await db.query(
    `select st.id, st.name, st.class_id, ${phoneSql} as phone, c.name as class_name, c.cutoff_time, c.out_time
     from students st join classes c on c.id = st.class_id
     where st.institute_id = $1 and st.machine_id = $2 and not st.disabled
     order by st.created_at`,
    [instituteId, machineId],
  );
  if (!all.length) return;
  const hhmm = time.slice(0, 5);
  const students = classesForPunch(all, hhmm);

  const { arrived, left } = await db.tx(async (t) => {
    const arrived = [];
    const left = [];
    for (const st of students) {
      const leaving = Boolean(st.out_time && hhmm >= st.out_time);
      const docId = await attendanceDoc(t, instituteId, st.class_id, date);
      const rec = await t.one(
        `select status, source, punched_at, out_at from attendance_records
         where attendance_id = $1 and student_id = $2 for update`,
        [docId, st.id],
      );
      const inTime = leaving ? null : hhmm;
      const outTime = leaving ? hhmm : null;
      if (!rec) {
        await t.query(
          `insert into attendance_records (attendance_id, student_id, position, status, source, punched_at, out_at)
           values ($1, $2, (select coalesce(max(position) + 1, 0) from attendance_records where attendance_id = $1),
             'present', 'machine', $3, $4)
           on conflict (attendance_id, student_id) do nothing`,
          [docId, st.id, inTime, outTime],
        );
        // A child whose only punch is the leaving one was there too, but no "reached" SMS.
        (leaving ? left : arrived).push(st);
      } else if (rec.source === 'auto' && rec.status === 'absent') {
        // Came after the cutoff: present (late); the absence SMS is no longer needed.
        await t.query(
          `update attendance_records set status = 'present', source = 'machine', punched_at = $3, out_at = $4
           where attendance_id = $1 and student_id = $2`,
          [docId, st.id, inTime, outTime],
        );
        await dismissAbsentSms(t, instituteId, st.class_id, date, st.id);
        (leaving ? left : arrived).push(st);
      } else if (leaving) {
        if (!rec.out_at) {
          await t.query('update attendance_records set out_at = $3 where attendance_id = $1 and student_id = $2', [
            docId,
            st.id,
            hhmm,
          ]);
          // No "left" SMS for a child the teacher marked absent.
          if (rec.status !== 'absent') left.push(st);
        }
      } else if (!rec.punched_at) {
        // Teacher already marked them (or only a leaving punch so far): note the arrival time.
        await t.query(
          'update attendance_records set punched_at = $3 where attendance_id = $1 and student_id = $2',
          [docId, st.id, hhmm],
        );
      }
    }
    return { arrived, left };
  });

  if (!live || (!arrived.length && !left.length)) return;
  const inst = await db.one('select attendance_sms, exit_sms from institutes where id = $1', [instituteId]);
  // One message per child per punch, even when they are in several classes.
  if (arrived.length && sendsPresent(inst.attendance_sms)) {
    await queuePunchSms(instituteId, arrived, {
      kind: 'present',
      title: `Present on ${dmy(date)} (fingerprint)`,
      key: presentKey(date),
      text: (st) => presentText(st.name, st.class_name, date, hhmm),
    });
  }
  if (left.length && inst.exit_sms) {
    await queuePunchSms(instituteId, left, {
      kind: 'out',
      title: `Left on ${dmy(date)} (fingerprint)`,
      key: exitKey(date),
      text: (st) => exitText(st.name, st.class_name, date, hhmm),
    });
  }
}

/** Stores new punches of a linked machine and marks attendance. Returns how many were new. */
async function recordPunches(device, punches, today = nowIST().date) {
  const pins = [...new Set(punches.map((p) => p.pin))];
  await rememberPins(device.sn, pins);
  // Someone punched with this ID, so it has a finger (or card) on the machine.
  await rememberFingers(device.sn, pins);
  let fresh = 0;
  for (const p of punches) {
    const row = await db.one(
      `insert into punches (institute_id, sn, pin, date, time) values ($1, $2, $3, $4, $5)
       on conflict (sn, pin, date, time) do nothing returning id`,
      [device.institute_id, device.sn, p.pin, p.date, p.time],
    );
    if (!row) continue;
    fresh += 1;
    if (p.date > today || daysBetween(p.date, today) > MAX_PAST_DAYS) continue;
    try {
      await applyPunch(device.institute_id, p, p.date === today);
    } catch (e) {
      console.error('[fingerprint] punch failed', p.pin, p.date, e.message);
    }
  }
  return fresh;
}

/**
 * Marks absent the students of [c] (class row + attendance_sms) who have no
 * mark today. Returns the number marked absent, or null if nobody of the
 * class punched (then nothing is done — checked again next minute).
 */
async function closeClass(c, date) {
  const result = await db.tx(async (t) => {
    const doc = await t.one('select * from attendance where class_id = $1 and date = $2 for update', [c.id, date]);
    if (!doc || doc.cutoff_done) return null;
    const punched = await t.one(
      'select 1 as x from attendance_records where attendance_id = $1 and (punched_at is not null or out_at is not null) limit 1',
      [doc.id],
    );
    if (!punched) return null;
    const missing = await t.query(
      `select st.id, st.name, ${phoneSql} as phone from students st
       where st.class_id = $1 and not st.disabled
         and not exists (select 1 from attendance_records r where r.attendance_id = $2 and r.student_id = st.id)
         and exists (
           select 1 from device_users u join devices d on d.sn = u.sn
           where d.institute_id = $3 and u.has_finger and u.pin = st.machine_id::text
         )
       order by st.created_at`,
      [c.id, doc.id, c.institute_id],
    );
    if (missing.length) {
      const params = [doc.id];
      const rows = missing.map((st, i) => {
        params.push(st.id, i);
        return `($1, $${params.length - 1}, (select coalesce(max(position) + 1, 0) from attendance_records where attendance_id = $1) + $${params.length}, 'absent', 'auto')`;
      });
      await t.query(
        `insert into attendance_records (attendance_id, student_id, position, status, source)
         values ${rows.join(', ')} on conflict (attendance_id, student_id) do nothing`,
        params,
      );
    }
    // Version bump: a screen opened before the cutoff must reload before saving over it.
    await t.query(
      `update attendance set cutoff_done = true, version = version + ${missing.length ? 1 : 0} where id = $1`,
      [doc.id],
    );
    if (missing.length && sendsAbsent(c.attendance_sms)) {
      const withPhone = missing.filter((st) => st.phone);
      if (withPhone.length) {
        const batch = await findOrCreateBatch(t, {
          instituteId: c.institute_id,
          classId: c.id,
          kind: 'absent',
          title: `${c.name} · Absent on ${dmy(date)}`,
          key: absentKey(c.id, date),
          userId: null,
        });
        await addMessages(
          t,
          batch.id,
          withPhone.map((st) => ({ student: st.id, name: st.name, phone: st.phone, body: absentText(st.name, c.name, date) })),
        );
      }
    }
    return missing.length;
  });
  if (result) console.log(`[fingerprint] ${c.name}: ${result} marked absent at cutoff ${c.cutoff_time}`);
  return result;
}

/** Closes every class whose cutoff time has passed today (runs every minute). */
async function runCutoffs(now = new Date()) {
  const { date, time } = nowIST(now);
  const due = await db.query(
    `select c.id, c.name, c.institute_id, c.cutoff_time, i.attendance_sms
     from classes c join institutes i on i.id = c.institute_id
     join attendance a on a.class_id = c.id and a.date = $1 and not a.cutoff_done
     where c.cutoff_time is not null and c.cutoff_time <= $2
       and exists (select 1 from devices d where d.institute_id = c.institute_id)`,
    [date, time],
  );
  let marked = 0;
  for (const c of due) {
    try {
      marked += (await closeClass(c, date)) || 0;
    } catch (e) {
      console.error('[fingerprint] cutoff failed', c.id, e.message);
    }
  }
  return marked;
}

/**
 * Asks every machine for its user list once a day (who is on it, who has a
 * finger), so "Finger enrolled" stays right. Returns how many were asked.
 */
async function queueDailyRefresh() {
  const rows = await db.query(
    `insert into device_commands (sn, kind)
     select d.sn, 'query_users' from devices d
     where d.last_seen_at > now() - interval '1 hour'
       and not exists (
         select 1 from device_commands c where c.sn = d.sn and c.kind = 'query_users'
           and (c.status in ('pending', 'sent') or c.created_at > now() - interval '24 hours')
       )
     returning sn`,
  );
  return rows.length;
}

/**
 * After a user list arrived ([sentAt] = when the machine was asked): IDs no
 * longer on the machine are forgotten, and "has a finger" is set from the list.
 * Skipped if the upload cannot be read (then nothing is forgotten).
 */
async function reconcileUsers(sn, sentAt) {
  const logs = await db.query(
    `select body from device_log where sn = $1 and at >= $2 and method = 'POST' and query not like '%ATTLOG%'`,
    [sn, sentAt],
  );
  const users = new Set();
  const fingers = new Set();
  for (const l of logs) {
    for (const p of parseUserPins(l.body)) users.add(p);
    for (const p of parseFingerPins(l.body)) fingers.add(p);
  }
  if (!users.size) return;
  // An incomplete upload must not make Kaksha forget (and later reuse) IDs still on the machine.
  const dev = await db.one('select users_count from devices where sn = $1', [sn]);
  if (dev?.users_count && users.size < dev.users_count) {
    await rememberPins(sn, [...users]);
    await rememberFingers(sn, [...fingers]);
    return;
  }
  // Keep IDs Kaksha is still writing to the machine.
  await db.query(
    `delete from device_users u where u.sn = $1 and not (u.pin = any($2::text[]))
       and not exists (select 1 from device_commands c where c.sn = u.sn and c.pin = u.pin
                       and c.kind = 'user' and c.status in ('pending', 'sent'))`,
    [sn, [...users]],
  );
  await rememberPins(sn, [...users]);
  if (fingers.size) {
    await db.query('update device_users set has_finger = (pin = any($2::text[])) where sn = $1', [sn, [...fingers]]);
  }
}

/** Every minute: class cutoffs, expiring old SMS, the daily machine refresh. */
async function runMinuteJobs(now = new Date()) {
  await runCutoffs(now).catch((e) => console.error('[fingerprint] cutoffs', e.message));
  await expireOldSms().catch((e) => console.error('[sms] expire', e.message));
  await queueDailyRefresh().catch((e) => console.error('[fingerprint] refresh', e.message));
  // Lazy: staffDays needs this module's exports.
  await require('./staffDays')
    .runStaffAlerts(nowIST(now))
    .catch((e) => console.error('[staff alerts]', e.message));
}

let timer = null;
/** Starts the once-a-minute jobs (not in tests). */
function startCutoffTimer() {
  if (timer) return;
  timer = setInterval(() => runMinuteJobs(), 60 * 1000);
  timer.unref();
}

// ---- Machine IDs -------------------------------------------------------------
/** Every Machine ID the institute uses: students, teachers (with or without login), IDs on its machines. */
async function usedMachineIds(t, instituteId) {
  const rows = await t.query(
    `select machine_id as n from students where institute_id = $1 and machine_id is not null
     union select machine_id from users where institute_id = $1 and machine_id is not null
     union select machine_id from machine_staff where institute_id = $1 and machine_id is not null
     union select pin::int from device_users u join devices d on d.sn = u.sn
       where d.institute_id = $1 and u.pin ~ '^[0-9]{1,9}$'`,
    [instituteId],
  );
  return new Set(rows.map((r) => r.n));
}

/** Who has Machine ID [id] in the institute (other than [except]): { name, kind } or null. */
async function machineIdOwner(t, instituteId, id, except = {}) {
  const row = await t.one(
    `select name, 'student' as kind from students
       where institute_id = $1 and machine_id = $2 and id is distinct from $3 and not disabled
     union all select name, 'teacher' from users where institute_id = $1 and machine_id = $2 and id is distinct from $4
     union all select name, 'teacher' from machine_staff where institute_id = $1 and machine_id = $2 and id is distinct from $4
     limit 1`,
    [instituteId, id, except.studentId ?? null, except.teacherId ?? null],
  );
  return row || null;
}

/**
 * Deletes from the institute's machines the IDs in [pins] that nobody in
 * Kaksha uses any more (e.g. a deleted student). Inside a transaction.
 * Returns how many delete commands were queued.
 */
async function removeFromMachines(t, instituteId, pins) {
  const list = [...new Set(pins.filter((p) => p != null).map(String))];
  if (!list.length) return 0;
  const free = [];
  for (const pin of list) {
    if (!(await machineIdOwner(t, instituteId, Number(pin)))) free.push(pin);
  }
  if (!free.length) return 0;
  const rows = await t.query(
    `insert into device_commands (sn, kind, pin)
     select u.sn, 'delete', u.pin from device_users u join devices d on d.sn = u.sn
     where d.institute_id = $1 and u.pin = any($2::text[])
       and not exists (select 1 from device_commands c where c.sn = u.sn and c.pin = u.pin
                       and c.kind = 'delete' and c.status in ('pending', 'sent'))
     returning id`,
    [instituteId, free],
  );
  return rows.length;
}

/**
 * Gives a Machine ID to every student of the institute without one, skipping
 * IDs already used by students or known to exist on its machines. A student
 * with the same name and parent mobile as one that has an ID (a copy in
 * another class) gets the same ID. Inside a transaction. Returns how many got one.
 */
async function assignMachineIds(t, instituteId) {
  const all = await t.query(
    `select id, name, parent_mobile, machine_id from students where institute_id = $1 order by created_at`,
    [instituteId],
  );
  const need = all.filter((st) => !st.machine_id);
  if (!need.length) return 0;
  const taken = await usedMachineIds(t, instituteId);
  const person = (st) => `${st.name.trim().toLowerCase()}|${st.parent_mobile}`;
  const idOf = new Map(all.filter((st) => st.machine_id).map((st) => [person(st), st.machine_id]));
  let next = 1;
  for (const st of need) {
    let id = idOf.get(person(st));
    if (!id) {
      while (taken.has(next)) next += 1;
      id = next;
      taken.add(id);
      idOf.set(person(st), id);
    }
    await t.query('update students set machine_id = $2 where id = $1', [st.id, id]);
  }
  return need.length;
}

/**
 * Next free Machine ID for one new student; null if the institute has no
 * machine that has reported its users yet (IDs are given when sending then).
 */
async function nextMachineId(instituteId, name, parentMobile) {
  const ready = await db.one(
    'select 1 as x from devices where institute_id = $1 and users_reported_at is not null limit 1',
    [instituteId],
  );
  if (!ready) return null;
  const same = await db.one(
    `select machine_id from students where institute_id = $1 and machine_id is not null
       and lower(trim(name)) = lower(trim($2)) and parent_mobile = $3 limit 1`,
    [instituteId, name, parentMobile || ''],
  );
  if (same) return same.machine_id;
  const used = await usedMachineIds(db, instituteId);
  let next = 1;
  while (used.has(next)) next += 1;
  return next;
}

// ---- Teachers ----------------------------------------------------------------
/** Teachers' Machine IDs start here, away from students' (1, 2, 3, …). */
const STAFF_ID_START = 9001;

/**
 * Gives a Machine ID (9001, 9002, …) to every active user (owner and staff)
 * of the institute without one, skipping IDs used by students, users or known
 * on its machines. Inside a transaction. Returns how many got one.
 */
async function assignStaffIds(t, instituteId) {
  const need = [
    ...(await t.query(
      "select id, 'users' as tbl from users where institute_id = $1 and active and machine_id is null order by created_at",
      [instituteId],
    )),
    ...(await t.query(
      "select id, 'machine_staff' as tbl from machine_staff where institute_id = $1 and active and machine_id is null order by created_at",
      [instituteId],
    )),
  ];
  if (!need.length) return 0;
  const taken = await usedMachineIds(t, instituteId);
  let next = STAFF_ID_START;
  for (const u of need) {
    while (taken.has(next)) next += 1;
    taken.add(next);
    await t.query(`update ${u.tbl} set machine_id = $2 where id = $1`, [u.id, next]);
  }
  return need.length;
}

module.exports = {
  usedMachineIds,
  machineIdOwner,
  removeFromMachines,
  reconcileUsers,
  queueDailyRefresh,
  runMinuteJobs,
  applyPunch,
  assignStaffIds,
  STAFF_ID_START,
  nowIST,
  time12,
  absentKey,
  absentText,
  exitText,
  classesForPunch,
  parseAttlog,
  parseUserPins,
  parseFingerPins,
  rememberPins,
  rememberFingers,
  recordPunches,
  runCutoffs,
  startCutoffTimer,
  assignMachineIds,
  nextMachineId,
};
