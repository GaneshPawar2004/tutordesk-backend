const express = require('express');

const db = require('../db');
const validate = require('../middleware/validate');
const { conflict, notFound } = require('../utils/errors');
const fp = require('../utils/fingerprint');
const s = require('../utils/schemas');

/**
 * Owner's "Fingerprint machine" screen: link a machine by its serial number,
 * choose which parent SMS fingerprint attendance creates, give students
 * Machine IDs and send them (ID + name) to the machine, where the owner then
 * only scans each student's finger.
 */
const router = express.Router();

const ONLINE_MINUTES = 3; // the machine checks in every ~30 s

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
  const [inst, devices, counts, students, unknown, last] = await Promise.all([
    db.one('select attendance_sms from institutes where id = $1', [instituteId]),
    db.query(
      `select d.*, d.last_seen_at > now() - interval '${ONLINE_MINUTES} minutes' as online,
         (select count(*)::int from device_users u where u.sn = d.sn) as known_ids,
         (select count(*)::int from device_commands c where c.sn = d.sn and c.status in ('pending', 'sent')) as waiting,
         (select count(*)::int from device_commands c where c.sn = d.sn and c.status = 'failed') as failed
       from devices d where d.institute_id = $1 order by d.created_at`,
      [instituteId],
    ),
    db.one(
      `select count(distinct pin)::int as punched from punches where institute_id = $1 and date = $2`,
      [instituteId, date],
    ),
    db.one(
      `select count(*) filter (where machine_id is null)::int as without_id, count(*)::int as total
       from students where institute_id = $1 and not disabled`,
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
  ]);
  return {
    attendanceSms: inst.attendance_sms,
    devices: devices.map((d) => ({
      sn: d.sn,
      online: Boolean(d.online),
      lastSeenAt: d.last_seen_at,
      // From the machine's own report (all users, including ones not in Kaksha).
      users: d.users_count,
      fingers: d.fingers_count,
      knownIds: d.known_ids,
      waiting: d.waiting,
      failed: d.failed,
    })),
    punchedToday: counts.punched,
    unknownToday: unknown.map((u) => ({ machineId: u.pin, time: u.time.slice(0, 5) })),
    lastPunch: last ? { machineId: last.pin, name: last.name, date: last.date, time: last.time.slice(0, 5) } : null,
    students: students.total,
    studentsWithoutId: students.without_id,
  };
}

router.get('/', async (req, res) => {
  res.json(await overview(req.instituteId));
});

/** Links a machine to this institute and gives every student a Machine ID. */
router.post('/', validate(s.z.object({ sn: snSchema })), async (req, res) => {
  const { sn } = req.body;
  const existing = await db.one('select institute_id from devices where sn = $1', [sn]);
  if (existing && existing.institute_id !== req.instituteId) {
    throw conflict('This machine is already linked to another tuition', 'DEVICE_TAKEN');
  }
  await db.tx(async (t) => {
    if (!existing) {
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
      // Ask the machine for all its user IDs (if its firmware supports it).
      await t.query("insert into device_commands (sn, kind) values ($1, 'query_users')", [sn]);
    }
    await fp.assignMachineIds(t, req.instituteId);
  });
  res.status(existing ? 200 : 201).json(await overview(req.instituteId));
});

router.delete('/:sn', async (req, res) => {
  const d = await deviceOf(req.instituteId, req.params.sn);
  await db.query('delete from devices where sn = $1', [d.sn]);
  res.json(await overview(req.instituteId));
});

router.patch(
  '/settings',
  validate(s.z.object({ attendanceSms: s.z.enum(['off', 'absent', 'present', 'both']) })),
  async (req, res) => {
    await db.query('update institutes set attendance_sms = $2 where id = $1', [req.instituteId, req.body.attendanceSms]);
    res.json(await overview(req.instituteId));
  },
);

/**
 * Sends every active student's Machine ID and name to the machine (it picks
 * them up within a minute). Students already sent with the same name are skipped.
 */
router.post('/:sn/send-students', async (req, res) => {
  const d = await deviceOf(req.instituteId, req.params.sn);
  const queued = await db.tx(async (t) => {
    await fp.assignMachineIds(t, req.instituteId);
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
    return todo.length;
  });
  res.json({ queued, ...(await overview(req.instituteId)) });
});

/** Students with their Machine IDs (printable list for enrolling fingers). */
router.get('/students', async (req, res) => {
  const rows = await db.query(
    `select st.id, st.name, st.machine_id, c.name as class_name from students st
     join classes c on c.id = st.class_id
     where st.institute_id = $1 and not st.disabled
     order by st.machine_id nulls last, c.created_at, st.created_at`,
    [req.instituteId],
  );
  res.json({
    students: rows.map((r) => ({ id: r.id, name: r.name, className: r.class_name, machineId: r.machine_id })),
  });
});

module.exports = router;
