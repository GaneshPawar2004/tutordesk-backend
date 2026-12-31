/**
 * Teacher attendance from the fingerprint machine (owner only).
 *
 * Teachers (staff and the owner) get a Machine ID from 9001 on and are sent to
 * the machine like students. Their punches are kept in `punches` like every
 * punch; for each day the first punch is "in" and the last punch at least
 * MIN_OUT_MINUTES later is "out".
 *
 *  GET   /staff-attendance?month=YYYY-MM   month report (+ today)
 *  POST  /staff-attendance/send            give IDs and send teachers to the machine
 *  PATCH /staff-attendance/:userId         change a teacher's Machine ID
 *  POST  /staff-attendance/people          add a teacher without a Kaksha login
 *  DELETE /staff-attendance/people/:id     remove such a teacher
 *  PUT   /staff-attendance/settings        { notifyTeacher, notifyOwner, notifyLate }
 *  POST  /staff-attendance/:personId/shifts  add a shift
 *  PUT   /staff-attendance/shifts/:id      change a shift
 *  DELETE /staff-attendance/shifts/:id     remove a shift
 *  POST  /staff-attendance/shifts/:id/copy { personIds } same shift for other teachers
 *  POST  /staff-attendance/leave           { date, personId? } leave (no personId = holiday)
 *  DELETE /staff-attendance/leave?date=&personId=
 *
 * Teachers without a login (machine_staff) are listed and sent like the others.
 * Days are worked out in utils/staffDays.js (shifts, leave, alerts).
 */
const express = require('express');
const db = require('../db');
const validate = require('../middleware/validate');
const { conflict, notFound } = require('../utils/errors');
const fp = require('../utils/fingerprint');
const s = require('../utils/schemas');

const router = express.Router();

const staffDays = require('../utils/staffDays');

/** The institute's machine that has reported its users (IDs can be sent), or null. */
const readyDevice = (instituteId) =>
  db.one(
    'select * from devices where institute_id = $1 and users_reported_at is not null order by created_at limit 1',
    [instituteId],
  );

const lastDay = (month) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

async function report(instituteId, month) {
  const { date: today, time: now } = fp.nowIST();
  const from = `${month}-01`;
  const to = lastDay(month);
  const device = await db.one('select * from devices where institute_id = $1 order by created_at limit 1', [
    instituteId,
  ]);
  const all = await db.query(
    `select p.*, coalesce(du.has_finger, false) as has_finger, coalesce(du.kaksha, false) as on_machine
     from (
       select id, name, role, active, machine_id, true as has_login, created_at from users where institute_id = $1
       union all
       select id, name, 'staff', active, machine_id, false, created_at from machine_staff where institute_id = $1
     ) p
     left join device_users du on du.sn = $2 and du.pin = p.machine_id::text
     order by p.role = 'owner' desc, p.created_at`,
    [instituteId, device?.sn ?? ''],
  );
  const days = await staffDays.daysOf(instituteId, all, from, to, { today, now });
  const todayDays =
    month === today.slice(0, 7) ? days : await staffDays.daysOf(instituteId, all, today, today, { today, now });
  const shifts = await staffDays.shiftsOf(instituteId);
  const inst = await db.one('select notify_teacher, notify_owner, notify_late from institutes where id = $1', [instituteId]);
  const holidays = (
    await db.query('select date from staff_leaves where institute_id = $1 and person_id is null and date between $2 and $3', [
      instituteId,
      from,
      to,
    ])
  ).map((r) => r.date);
  // Former staff only while they have punches in the month.
  const users = all.filter((u) => u.active || days.get(u.id).length);
  const waiting = device
    ? (
        await db.one(
          `select count(*)::int as n from device_commands
           where sn = $1 and kind = 'user' and status in ('pending', 'sent') and pin = any($2::text[])`,
          [device.sn, users.filter((u) => u.machine_id).map((u) => String(u.machine_id))],
        )
      ).n
    : 0;
  return {
    month,
    today,
    minOutMinutes: staffDays.MIN_GAP,
    settings: { notifyTeacher: inst.notify_teacher, notifyOwner: inst.notify_owner, notifyLate: inst.notify_late },
    holidays,
    machine: device ? { sn: device.sn, ready: Boolean(device.users_reported_at) } : null,
    waiting,
    staff: users.map((u) => {
      const list = days.get(u.id);
      return {
        ...staffDays.summary(list),
        id: u.id,
        name: u.name,
        role: u.role,
        active: u.active,
        // false: attendance only (no Kaksha login).
        hasLogin: u.has_login,
        machineId: u.machine_id,
        onMachine: u.on_machine,
        hasFinger: u.has_finger,
        today: todayDays.get(u.id).find((d) => d.date === today) ?? null,
        shifts: shifts.get(u.id) || [],
        days: list,
      };
    }),
  };
}

const monthSchema = s.z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use month format YYYY-MM')
  .optional();

router.get('/', validate(s.z.object({ month: monthSchema }), 'query'), async (req, res) => {
  res.json(await report(req.instituteId, req.query.month || fp.nowIST().date.slice(0, 7)));
});

/** Gives teachers without one a Machine ID and sends new/renamed teachers to the machine. */
router.post('/send', async (req, res) => {
  const d = await readyDevice(req.instituteId);
  if (!d) {
    throw conflict(
      'Link the fingerprint machine first (Profile → Fingerprint machine) and wait until it is ready.',
      'MACHINE_NOT_READY',
    );
  }
  const queued = await db.tx(async (t) => {
    await fp.assignStaffIds(t, req.instituteId);
    const people = await t.query(
      `select machine_id, name from users where institute_id = $1 and active and machine_id is not null
       union all select machine_id, name from machine_staff where institute_id = $1 and active and machine_id is not null`,
      [req.instituteId],
    );
    const sent = new Set(
      (
        await t.query("select pin, name from device_commands where sn = $1 and kind = 'user' and status <> 'failed'", [
          d.sn,
        ])
      ).map((c) => `${c.pin}|${c.name}`),
    );
    const todo = people
      .map((p) => ({ pin: String(p.machine_id), name: p.name.trim() }))
      .filter((p) => !sent.has(`${p.pin}|${p.name}`));
    for (const p of todo) {
      await t.query("insert into device_commands (sn, kind, pin, name) values ($1, 'user', $2, $3)", [d.sn, p.pin, p.name]);
    }
    await t.query(
      `insert into device_users (sn, pin, kaksha) select $1, unnest($2::text[]), true
       on conflict (sn, pin) do update set kaksha = true`,
      [d.sn, people.map((p) => String(p.machine_id))],
    );
    return todo.length;
  });
  res.json({ queued, ...(await report(req.instituteId, fp.nowIST().date.slice(0, 7))) });
});

const current = (req) => report(req.instituteId, fp.nowIST().date.slice(0, 7));

router.put(
  '/settings',
  validate(
    s.z.object({
      notifyTeacher: s.z.boolean().optional(),
      notifyOwner: s.z.boolean().optional(),
      notifyLate: s.z.boolean().optional(),
    }),
  ),
  async (req, res) => {
    const b = req.body;
    await db.query(
      `update institutes set notify_teacher = coalesce($2, notify_teacher), notify_owner = coalesce($3, notify_owner),
         notify_late = coalesce($4, notify_late) where id = $1`,
      [req.instituteId, b.notifyTeacher ?? null, b.notifyOwner ?? null, b.notifyLate ?? null],
    );
    res.json(await current(req));
  },
);

/** A teacher (with or without login) of the institute, or 404. */
async function personOf(instituteId, id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw notFound('Teacher');
  const p =
    (await db.one('select id, name from users where id = $1 and institute_id = $2', [id, instituteId])) ||
    (await db.one('select id, name from machine_staff where id = $1 and institute_id = $2', [id, instituteId]));
  if (!p) throw notFound('Teacher');
  return p;
}

const hhmm = s.z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use time format HH:MM');
const shiftSchema = s.z
  .object({
    name: s.z.string().trim().min(1).max(30),
    start: hhmm,
    end: hhmm,
    inUntil: hhmm,
    outAfter: hhmm,
    days: s.z.array(s.z.number().int().min(1).max(7)).min(1).max(7),
  })
  .refine((x) => x.start < x.end, { message: 'The shift must end after it starts', path: ['end'] })
  .refine((x) => x.inUntil >= x.start && x.inUntil < x.end, {
    message: 'Check-in time must be between the start and the end of the shift',
    path: ['inUntil'],
  })
  .refine((x) => x.outAfter >= x.end, { message: 'Check-out reminder must be at or after the end', path: ['outAfter'] });

/** Throws if [x] overlaps another shift of the teacher on a shared day. */
async function assertNoOverlap(t, instituteId, personId, x, exceptId = null) {
  const others = await t.query(
    'select name, start_time, end_time, days from staff_shifts where institute_id = $1 and person_id = $2 and id <> $3',
    [instituteId, personId, exceptId || '00000000-0000-0000-0000-000000000000'],
  );
  const clash = others.find(
    (o) => o.days.some((d) => x.days.includes(Number(d))) && x.start < o.end_time && o.start_time < x.end,
  );
  if (clash) {
    throw conflict(`This overlaps the ${clash.name} shift (${clash.start_time}–${clash.end_time})`, 'SHIFT_OVERLAP');
  }
}

const shiftParams = (x) => [x.name, x.start, x.end, x.inUntil, x.outAfter, [...new Set(x.days)].sort()];

router.post('/:personId/shifts', validate(shiftSchema), async (req, res) => {
  const p = await personOf(req.instituteId, req.params.personId);
  await assertNoOverlap(db, req.instituteId, p.id, req.body);
  await db.query(
    `insert into staff_shifts (institute_id, person_id, name, start_time, end_time, in_until, out_after, days)
     values ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [req.instituteId, p.id, ...shiftParams(req.body)],
  );
  res.status(201).json(await current(req));
});

const shiftOf = async (instituteId, id) => {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) throw notFound('Shift');
  const sh = await db.one('select * from staff_shifts where id = $1 and institute_id = $2', [id, instituteId]);
  if (!sh) throw notFound('Shift');
  return sh;
};

router.put('/shifts/:id', validate(shiftSchema), async (req, res) => {
  const sh = await shiftOf(req.instituteId, req.params.id);
  await assertNoOverlap(db, req.instituteId, sh.person_id, req.body, sh.id);
  await db.query(
    `update staff_shifts set name = $2, start_time = $3, end_time = $4, in_until = $5, out_after = $6, days = $7
     where id = $1`,
    [sh.id, ...shiftParams(req.body)],
  );
  res.json(await current(req));
});

router.delete('/shifts/:id', async (req, res) => {
  const sh = await shiftOf(req.instituteId, req.params.id);
  await db.query('delete from staff_shifts where id = $1', [sh.id]);
  res.json(await current(req));
});

/** Gives other teachers the same shift (skips those it would overlap). */
router.post(
  '/shifts/:id/copy',
  validate(s.z.object({ personIds: s.z.array(s.z.string()).min(1).max(200) })),
  async (req, res) => {
    const sh = await shiftOf(req.instituteId, req.params.id);
    const x = {
      name: sh.name,
      start: sh.start_time,
      end: sh.end_time,
      inUntil: sh.in_until,
      outAfter: sh.out_after,
      days: sh.days.map(Number),
    };
    const copied = [];
    const skipped = [];
    for (const id of new Set(req.body.personIds)) {
      if (id === sh.person_id) continue;
      const p = await personOf(req.instituteId, id);
      try {
        await assertNoOverlap(db, req.instituteId, p.id, x);
      } catch {
        skipped.push(p.name);
        continue;
      }
      await db.query(
        `insert into staff_shifts (institute_id, person_id, name, start_time, end_time, in_until, out_after, days)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [req.instituteId, p.id, ...shiftParams(x)],
      );
      copied.push(p.name);
    }
    res.json({ copied, skipped, ...(await current(req)) });
  },
);

const dateSchema = s.z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use date format YYYY-MM-DD');

/** Leave for one teacher, or a holiday for everyone (no personId): no alerts, no absent. */
router.post(
  '/leave',
  validate(s.z.object({ date: dateSchema, personId: s.z.string().nullable().optional() })),
  async (req, res) => {
    const p = req.body.personId ? await personOf(req.instituteId, req.body.personId) : null;
    await db.query(
      `insert into staff_leaves (institute_id, person_id, date) values ($1, $2, $3) on conflict do nothing`,
      [req.instituteId, p?.id ?? null, req.body.date],
    );
    res.status(201).json(await report(req.instituteId, req.body.date.slice(0, 7)));
  },
);

router.delete(
  '/leave',
  validate(s.z.object({ date: dateSchema, personId: s.z.string().optional() }), 'query'),
  async (req, res) => {
    const p = req.query.personId ? await personOf(req.instituteId, req.query.personId) : null;
    await db.query(
      'delete from staff_leaves where institute_id = $1 and date = $2 and person_id is not distinct from $3::uuid',
      [req.instituteId, req.query.date, p?.id ?? null],
    );
    res.json(await report(req.instituteId, req.query.date.slice(0, 7)));
  },
);

/**
 * Sets a teacher's Machine ID, e.g. the number they already have on the
 * machine (their fingerprint then works at once). Not one a student or another
 * teacher has.
 */
router.patch(
  '/:userId',
  validate(s.z.object({ machineId: s.z.number().int().min(1).max(2147483647) })),
  async (req, res) => {
    const u =
      (await db.one("select id, machine_id, 'users' as tbl from users where id = $1 and institute_id = $2", [
        req.params.userId,
        req.instituteId,
      ])) ||
      (await db.one("select id, machine_id, 'machine_staff' as tbl from machine_staff where id = $1 and institute_id = $2", [
        req.params.userId,
        req.instituteId,
      ]));
    if (!u) throw notFound('Teacher');
    const id = req.body.machineId;
    const other = await fp.machineIdOwner(db, req.instituteId, id, { teacherId: u.id });
    if (other) {
      throw conflict(
        `Machine ID ${id} is given to ${other.kind === 'student' ? 'student ' : ''}${other.name}`,
        'DUPLICATE_MACHINE_ID',
      );
    }
    await db.query(`update ${u.tbl} set machine_id = $2 where id = $1`, [u.id, id]);
    res.json(await report(req.instituteId, fp.nowIST().date.slice(0, 7)));
  },
);

/** Adds a teacher who has no Kaksha login (only their attendance is kept). */
router.post('/people', validate(s.z.object({ name: s.z.string().trim().min(1).max(60) })), async (req, res) => {
  await db.query('insert into machine_staff (institute_id, name) values ($1, $2)', [req.instituteId, req.body.name]);
  res.status(201).json(await report(req.instituteId, fp.nowIST().date.slice(0, 7)));
});

/** Removes a teacher without a login (and their ID from the machine). Their past punches stay. */
router.delete('/people/:id', async (req, res) => {
  const p = await db.one('select * from machine_staff where id = $1 and institute_id = $2', [
    req.params.id,
    req.instituteId,
  ]);
  if (!p) throw notFound('Teacher');
  await db.tx(async (t) => {
    await t.query('delete from machine_staff where id = $1', [p.id]);
    await t.query('delete from staff_shifts where person_id = $1', [p.id]);
    await t.query('delete from staff_leaves where person_id = $1', [p.id]);
    await fp.removeFromMachines(t, req.instituteId, [p.machine_id]);
  });
  res.json(await report(req.instituteId, fp.nowIST().date.slice(0, 7)));
});

module.exports = router;
module.exports.report = report;
