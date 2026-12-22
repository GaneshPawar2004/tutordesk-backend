const express = require('express');

const db = require('../db');
const validate = require('../middleware/validate');
const { conflict, notFound } = require('../utils/errors');
const fp = require('../utils/fingerprint');
const s = require('../utils/schemas');

/**
 * Owner's "Fingerprint machine" screen: link a machine (tap one that is
 * trying to connect, or type its serial number), choose which parent SMS
 * fingerprint attendance creates, give students Machine IDs and send them
 * (ID + name) to the machine, where the owner then only scans each finger.
 *
 * Machine IDs are given only after the machine has reported all its users,
 * so a student never silently gets the ID of someone already on the machine.
 */
const router = express.Router();

const ONLINE_MINUTES = 3; // the machine checks in every ~30 s
const NEW_MACHINE_MINUTES = 15; // unlinked machines seen this recently are offered for linking

const snSchema = s.z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{6,30}$/, 'Serial number: letters and numbers only (see the machine’s Device Info)');

async function deviceOf(instituteId, sn) {
  const d = await db.one('select * from devices where sn = $1 and institute_id = $2', [String(sn).toUpperCase(), instituteId]);
  if (!d) throw notFound('Machine');
  return d;
}

/** Everything the screen shows. */
async function overview(instituteId) {
  const { date } = fp.nowIST();
  const [inst, devices, counts, students, unknown, last, waitingMachines] = await Promise.all([
    db.one('select attendance_sms, exit_sms from institutes where id = $1', [instituteId]),
    db.query(
      `select d.*, d.last_seen_at > now() - interval '${ONLINE_MINUTES} minutes' as online,
         (select count(*)::int from device_users u where u.sn = d.sn) as known_ids,
         (select count(*)::int from device_commands c
           where c.sn = d.sn and c.kind = 'user' and c.status in ('pending', 'sent')) as waiting,
         (select count(*)::int from device_commands c
           where c.sn = d.sn and c.kind = 'user' and c.status = 'failed') as failed
       from devices d where d.institute_id = $1 order by d.created_at`,
      [instituteId],
    ),
    db.one(
      `select count(distinct pin)::int as punched from punches where institute_id = $1 and date = $2`,
      [instituteId, date],
    ),
    db.one(
      `select count(*) filter (where st.machine_id is null)::int as without_id, count(*)::int as total,
         count(*) filter (where exists (
           select 1 from device_users u join devices d on d.sn = u.sn
           where d.institute_id = $1 and u.has_finger and u.pin = st.machine_id::text))::int as with_finger
       from students st where st.institute_id = $1 and not st.disabled`,
      [instituteId],
    ),
    // Punched today but no student has this Machine ID.
    db.query(
      `select p.pin, min(p.time) as time from punches p
       where p.institute_id = $1 and p.date = $2
         and not exists (select 1 from students st where st.institute_id = $1 and st.machine_id::text = p.pin)
       group by p.pin order by min(p.time)`,
      [instituteId, date],
    ),
    db.one(
      `select p.pin, p.date, p.time, (select st.name from students st
         where st.institute_id = $1 and st.machine_id::text = p.pin order by st.created_at limit 1) as name
       from punches p where p.institute_id = $1 order by p.date desc, p.time desc, p.id desc limit 1`,
      [instituteId],
    ),
    // Machines calling the server right now that nobody has linked yet.
    db.query(
      `select upper(l.sn) as sn, max(l.at) as at from device_log l
       where l.at > now() - interval '${NEW_MACHINE_MINUTES} minutes' and l.sn ~ '^[A-Za-z0-9]{6,30}$'
         and not exists (select 1 from devices d where d.sn = upper(l.sn))
       group by upper(l.sn) order by max(l.at) desc limit 5`,
    ),
  ]);
  return {
    attendanceSms: inst.attendance_sms,
    // SMS to parents when the child punches out.
    exitSms: inst.exit_sms,
    devices: devices.map((d) => ({
      sn: d.sn,
      online: Boolean(d.online),
      lastSeenAt: d.last_seen_at,
      // The machine has reported all its users (Machine IDs can be given).
      ready: Boolean(d.users_reported_at),
      // From the machine's own report (all users, including ones not in Kaksha).
      users: d.users_count,
      fingers: d.fingers_count,
      knownIds: d.known_ids,
      // Students not yet picked up by the machine / refused by it.
      waiting: d.waiting,
      failed: d.failed,
    })),
    waitingMachines: waitingMachines.map((m) => ({ sn: m.sn, lastSeenAt: m.at })),
    punchedToday: counts.punched,
    unknownToday: unknown.map((u) => ({ machineId: u.pin, time: u.time.slice(0, 5) })),
    lastPunch: last ? { machineId: last.pin, name: last.name, date: last.date, time: last.time.slice(0, 5) } : null,
    students: students.total,
    studentsWithoutId: students.without_id,
    studentsWithFinger: students.with_finger,
  };
}

router.get('/', async (req, res) => {
  res.json(await overview(req.instituteId));
});

/**
 * Links a machine to this institute and asks it for all its users.
 * `seen: false` = this serial number has never called the server (typo, or
 * the machine is not set up yet).
 */
router.post('/', validate(s.z.object({ sn: snSchema })), async (req, res) => {
  const { sn } = req.body;
  const existing = await db.one('select institute_id from devices where sn = $1', [sn]);
  if (existing && existing.institute_id !== req.instituteId) {
    throw conflict('This machine is already linked to another tuition', 'DEVICE_TAKEN');
  }
  const seen = await db.one('select 1 as x from device_log where upper(sn) = $1 limit 1', [sn]);
  if (!existing) {
    await db.tx(async (t) => {
      await t.query('insert into devices (sn, institute_id) values ($1, $2)', [sn, req.instituteId]);
      // IDs the machine already used before it was linked (from the setup log).
      const logged = await t.query(
        `select body from device_log where upper(sn) = $1 and query like '%ATTLOG%' order by id desc limit 500`,
        [sn],
      );
      const pins = new Set();
      for (const r of logged) for (const p of fp.parseAttlog(r.body)) pins.add(p.pin);
      if (pins.size) {
        await t.query('insert into device_users (sn, pin) select $1, unnest($2::text[]) on conflict do nothing', [
          sn,
          [...pins],
        ]);
      }
      // Ask the machine for all its user IDs; Machine IDs are given after it answers.
      await t.query("insert into device_commands (sn, kind) values ($1, 'query_users')", [sn]);
    });
  }
  res.status(existing ? 200 : 201).json({ seen: Boolean(seen), ...(await overview(req.instituteId)) });
});

router.delete('/:sn', async (req, res) => {
  const d = await deviceOf(req.instituteId, req.params.sn);
  await db.query('delete from devices where sn = $1', [d.sn]);
  res.json(await overview(req.instituteId));
});

router.patch(
  '/settings',
  validate(
    s.z.object({
      attendanceSms: s.z.enum(['off', 'absent', 'present', 'both']).optional(),
      exitSms: s.z.boolean().optional(),
    }),
  ),
  async (req, res) => {
    if (req.body.attendanceSms) {
      await db.query('update institutes set attendance_sms = $2 where id = $1', [req.instituteId, req.body.attendanceSms]);
    }
    if (typeof req.body.exitSms === 'boolean') {
      await db.query('update institutes set exit_sms = $2 where id = $1', [req.instituteId, req.body.exitSms]);
    }
    res.json(await overview(req.instituteId));
  },
);

/**
 * Sends every active student's Machine ID and name to the machine (it picks
 * them up within a minute). Students already sent with the same name are skipped.
 *
 * Students whose Machine ID belongs to someone else on the machine (not added
 * by Kaksha) are not sent: the answer lists them in `clashes`. Send again
 * with `renumber: true` (give them free IDs) or `keep: true` (use the IDs anyway).
 */
router.post(
  '/:sn/send-students',
  validate(s.z.object({ renumber: s.z.boolean().default(false), keep: s.z.boolean().default(false) }).default({})),
  async (req, res) => {
    const d = await deviceOf(req.instituteId, req.params.sn);
    if (!d.users_reported_at) {
      throw conflict(
        'The machine has not reported its users yet. Make sure it is on and connected, wait a minute and try again.',
        'MACHINE_NOT_READY',
      );
    }
    const { renumber, keep } = req.body;
    const result = await db.tx(async (t) => {
      const clashing = () =>
        t.query(
          `select distinct on (st.machine_id) st.machine_id, st.name, u.has_finger from students st
           join device_users u on u.sn = $2 and u.pin = st.machine_id::text and not u.kaksha
           where st.institute_id = $1 and not st.disabled
           order by st.machine_id, st.created_at`,
          [req.instituteId, d.sn],
        );
      let clashes = await clashing();
      if (clashes.length && renumber) {
        // Kaksha may already have written a student's name onto those people:
        // clear it again (the machine keeps their own fingerprints).
        const renamed = await t.query(
          `select distinct pin from device_commands
           where sn = $1 and kind = 'user' and status = 'done' and name <> '' and pin = any($2::text[])`,
          [d.sn, clashes.map((c) => String(c.machine_id))],
        );
        for (const r of renamed) {
          await t.query("insert into device_commands (sn, kind, pin, name) values ($1, 'user', $2, '')", [d.sn, r.pin]);
        }
        await t.query(
          'update students set machine_id = null where institute_id = $1 and machine_id = any($2::int[])',
          [req.instituteId, clashes.map((c) => c.machine_id)],
        );
        clashes = [];
      }
      await fp.assignMachineIds(t, req.instituteId);
      if (!clashes.length) clashes = await clashing();
      if (clashes.length && !keep) return { queued: 0, clashes };

      // One entry per Machine ID (copies in other classes share it).
      const people = await t.query(
        `select distinct on (machine_id) machine_id, name from students
         where institute_id = $1 and not disabled and machine_id is not null
         order by machine_id, created_at`,
        [req.instituteId],
      );
      const sent = new Set(
        (
          await t.query(
            "select pin, name from device_commands where sn = $1 and kind = 'user' and status <> 'failed'",
            [d.sn],
          )
        ).map((c) => `${c.pin}|${c.name}`),
      );
      const todo = people
        .map((p) => ({ pin: String(p.machine_id), name: p.name.trim() }))
        .filter((p) => !sent.has(`${p.pin}|${p.name}`));
      for (const p of todo) {
        await t.query("insert into device_commands (sn, kind, pin, name) values ($1, 'user', $2, $3)", [
          d.sn,
          p.pin,
          p.name,
        ]);
      }
      // These IDs are Kaksha's on this machine from now on.
      await t.query(
        `insert into device_users (sn, pin, kaksha) select $1, unnest($2::text[]), true
         on conflict (sn, pin) do update set kaksha = true`,
        [d.sn, people.map((p) => String(p.machine_id))],
      );
      return { queued: todo.length, clashes: [] };
    });
    res.json({
      queued: result.queued,
      clashes: result.clashes.map((c) => ({ machineId: c.machine_id, name: c.name, hasFinger: c.has_finger })),
      ...(await overview(req.instituteId)),
    });
  },
);

/** Students with their Machine IDs (printable list for enrolling fingers). */
router.get('/students', async (req, res) => {
  const rows = await db.query(
    `select st.id, st.name, st.machine_id, c.name as class_name,
       exists (select 1 from device_users u join devices d on d.sn = u.sn
         where d.institute_id = $1 and u.has_finger and u.pin = st.machine_id::text) as has_finger
     from students st join classes c on c.id = st.class_id
     where st.institute_id = $1 and not st.disabled
     order by st.machine_id nulls last, c.created_at, st.created_at`,
    [req.instituteId],
  );
  res.json({
    students: rows.map((r) => ({
      id: r.id,
      name: r.name,
      className: r.class_name,
      machineId: r.machine_id,
      hasFinger: r.has_finger,
    })),
  });
});

module.exports = router;
