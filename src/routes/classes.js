const express = require('express');

const db = require('../db');
const fp = require('../utils/fingerprint');
const validate = require('../middleware/validate');
const { requireOwner } = require('../middleware/auth');
const { findOwned } = require('../utils/scope');
const { conflict } = require('../utils/errors');
const s = require('../utils/schemas');

const router = express.Router();

const toPublic = (c, studentCount = 0) => ({
  id: c.id,
  name: c.name,
  studentCount,
  // Fingerprint attendance: unpunched students are absent after this time (HH:MM, India).
  cutoffTime: c.cutoff_time ?? null,
  // Fingerprint: punches from this time on count as leaving.
  outTime: c.out_time ?? null,
  createdAt: c.created_at,
});

const nameKey = (name) => name.trim().toLowerCase();

async function assertUniqueName(instituteId, name, exceptId) {
  const clash = await db.one(
    'select id from classes where institute_id = $1 and name_key = $2 and id is distinct from $3',
    [instituteId, nameKey(name), exceptId ?? null],
  );
  if (clash) throw conflict('This class already exists', 'DUPLICATE');
}

const countStudents = async (classId) =>
  (await db.one('select count(*)::int as n from students where class_id = $1', [classId])).n;

router.get('/', async (req, res) => {
  const classes = await db.query(
    `select c.*, (select count(*)::int from students st where st.class_id = c.id) as student_count
     from classes c where c.institute_id = $1 order by c.created_at`,
    [req.instituteId],
  );
  res.json({ classes: classes.map((c) => toPublic(c, c.student_count)) });
});

const nameField = s.z.string().trim().min(1, 'Please enter a class name').max(60);
const cutoffField = s.z
  .string()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use time format HH:MM')
  .nullable();
const nameSchema = s.z.object({ name: nameField, cutoffTime: cutoffField.optional(), outTime: cutoffField.optional() });
const updateSchema = s.z.object({
  name: nameField.optional(),
  cutoffTime: cutoffField.optional(),
  outTime: cutoffField.optional(),
});

router.post('/', validate(nameSchema), async (req, res) => {
  await assertUniqueName(req.instituteId, req.body.name);
  const c = await db.one(
    'insert into classes (institute_id, name, name_key, cutoff_time, out_time) values ($1, $2, $3, $4, $5) returning *',
    [req.instituteId, req.body.name, nameKey(req.body.name), req.body.cutoffTime ?? null, req.body.outTime ?? null],
  );
  res.status(201).json({ class: toPublic(c) });
});

router.patch('/:id', validate(updateSchema), async (req, res) => {
  const c = await findOwned('classes', req.params.id, req.instituteId, 'Class');
  const name = req.body.name ?? c.name;
  if ('name' in req.body) await assertUniqueName(req.instituteId, name, c.id);
  const cutoff = 'cutoffTime' in req.body ? req.body.cutoffTime : c.cutoff_time;
  const out = 'outTime' in req.body ? req.body.outTime : c.out_time;
  const updated = await db.one(
    'update classes set name = $2, name_key = $3, cutoff_time = $4, out_time = $5 where id = $1 returning *',
    [c.id, name, nameKey(name), cutoff, out],
  );
  res.json({ class: toPublic(updated, await countStudents(c.id)) });
});

// Deleting a class removes its students, attendance, tests and payments (cascade).
router.delete('/:id', requireOwner, async (req, res) => {
  const c = await findOwned('classes', req.params.id, req.instituteId, 'Class');
  await db.tx(async (t) => {
    const ids = await t.query('select machine_id from students where class_id = $1 and machine_id is not null', [c.id]);
    await t.query('delete from classes where id = $1', [c.id]);
    // Its students off the fingerprint machine too (unless they are also in another class).
    await fp.removeFromMachines(
      t,
      req.instituteId,
      ids.map((r) => r.machine_id),
    );
  });
  res.status(204).end();
});

module.exports = router;
