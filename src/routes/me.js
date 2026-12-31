/**
 * The signed-in user's own things (any role).
 *
 *  GET    /me/attendance?month=YYYY-MM   my fingerprint attendance (only mine)
 *  POST   /me/push-token { token }       this phone gets push notifications
 *  DELETE /me/push-token { token }       (on logout)
 *  GET    /me/notifications              my last 50 notifications
 *  POST   /me/notifications/read         mark them all read
 */
const express = require('express');
const db = require('../db');
const validate = require('../middleware/validate');
const fp = require('../utils/fingerprint');
const s = require('../utils/schemas');
const { report } = require('./staffAttendance');

const router = express.Router();

const monthSchema = s.z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use month format YYYY-MM')
  .optional();

router.get('/attendance', validate(s.z.object({ month: monthSchema }), 'query'), async (req, res) => {
  const rep = await report(req.instituteId, req.query.month || fp.nowIST().date.slice(0, 7));
  const me = rep.staff.find((p) => p.id === req.user.id) ?? null;
  res.json({ month: rep.month, today: rep.today, machine: Boolean(rep.machine), holidays: rep.holidays, me });
});

const tokenSchema = s.z.object({ token: s.z.string().min(10).max(4096) });

router.post('/push-token', validate(tokenSchema), async (req, res) => {
  await db.query(
    `insert into push_tokens (token, user_id) values ($1, $2)
     on conflict (token) do update set user_id = $2, updated_at = now()`,
    [req.body.token, req.user.id],
  );
  res.json({ ok: true });
});

router.delete('/push-token', validate(tokenSchema), async (req, res) => {
  await db.query('delete from push_tokens where token = $1 and user_id = $2', [req.body.token, req.user.id]);
  res.json({ ok: true });
});

router.get('/notifications', async (req, res) => {
  const rows = await db.query(
    'select id, kind, title, body, read, created_at from notifications where user_id = $1 order by created_at desc limit 50',
    [req.user.id],
  );
  res.json({
    notifications: rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.title,
      body: r.body,
      read: r.read,
      createdAt: r.created_at,
    })),
    unread: rows.filter((r) => !r.read).length,
  });
});

router.post('/notifications/read', async (req, res) => {
  await db.query('update notifications set read = true where user_id = $1 and not read', [req.user.id]);
  res.json({ ok: true });
});

module.exports = router;
