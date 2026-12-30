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
 *
 * Teachers without a login (machine_staff) are listed and sent like the others.
 */
const express = require('express');
const db = require('../db');
const validate = require('../middleware/validate');
const { conflict, notFound } = require('../utils/errors');
const fp = require('../utils/fingerprint');
const s = require('../utils/schemas');

const router = express.Router();

/** A later punch closer than this to the first one is a double punch, not "out". */
const MIN_OUT_MINUTES = 15;

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** The institute's machine that has reported its users (IDs can be sent), or null. */
const readyDevice = (instituteId) =>
  db.one(
    'select * from devices where institute_id = $1 and users_reported_at is not null order by created_at limit 1',
    [instituteId],
  );

/** First/last punch of each teacher's days in [from, to] → Map(userId → [{ date, in, out, minutes }]). */
async function daysOf(instituteId, users, from, to) {
  const byPin = new Map(users.filter((u) => u.machine_id).map((u) => [String(u.machine_id), u.id]));
  const out = new Map(users.map((u) => [u.id, []]));
  if (!byPin.size) return out;
  const rows = await db.query(
    `select pin, date, array_agg(left(time, 5) order by time) as times from punches
     where institute_id = $1 and date between $2 and $3 and pin = any($4::text[])
     group by pin, date order by date`,
    [instituteId, from, to, [...byPin.keys()]],
  );
  for (const r of rows) {
    const first = r.times[0];
    const last = r.times[r.times.length - 1];
    const left = minutes(last) - minutes(first) >= MIN_OUT_MINUTES ? last : null;
    out.get(byPin.get(r.pin)).push({
      date: r.date,
      in: first,
      out: left,
      minutes: left ? minutes(left) - minutes(first) : 0,
    });
  }
  return out;
}

const lastDay = (month) => {
  const [y, m] = month.split('-').map(Number);
  return `${month}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`;
};

async function report(instituteId, month) {
  const { date: today } = fp.nowIST();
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
  const days = await daysOf(instituteId, all, from, to);
  const todayDays = month === today.slice(0, 7) ? days : await daysOf(instituteId, all, today, today);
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
    minOutMinutes: MIN_OUT_MINUTES,
    machine: device ? { sn: device.sn, ready: Boolean(device.users_reported_at) } : null,
    waiting,
    staff: users.map((u) => {
      const list = days.get(u.id);
      return {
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
        days: list,
        daysPresent: list.length,
        totalMinutes: list.reduce((n, d) => n + d.minutes, 0),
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
    await fp.removeFromMachines(t, req.instituteId, [p.machine_id]);
  });
  res.json(await report(req.instituteId, fp.nowIST().date.slice(0, 7)));
});

module.exports = router;
