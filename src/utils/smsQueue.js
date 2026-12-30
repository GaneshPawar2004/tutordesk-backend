/**
 * Shared helpers for the parent SMS queue (see routes/sms.js).
 *
 * A batch with a dedupe key ("absent:<class>:<date>", "fees:<class>:<day>", …)
 * exists once per institute: asking for it again returns the same batch and
 * adds only students not in it yet, so nobody is messaged twice.
 */

const db = require('../db');

/** Kinds whose messages contain fee amounts (need fee access). */
const FEE_KINDS = ['fees', 'receipt'];

/** Finds the batch with [key] or creates it. Use inside a transaction. */
async function findOrCreateBatch(t, { instituteId, classId, kind, title, key, userId }) {
  if (key) {
    const existing = await t.one('select * from sms_batches where institute_id = $1 and dedupe_key = $2', [
      instituteId,
      key,
    ]);
    if (existing) return existing;
  }
  return t.one(
    `insert into sms_batches (institute_id, class_id, kind, title, created_by, dedupe_key)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (institute_id, dedupe_key) where dedupe_key is not null
       do update set title = excluded.title
     returning *`,
    [instituteId, classId ?? null, kind, title, userId, key ?? null],
  );
}

/**
 * Adds [messages] ({student?, name, phone, body}) to the batch, skipping students
 * already in it. Use inside a transaction.
 */
async function addMessages(t, batchId, messages) {
  if (!messages.length) return;
  const { n } = await t.one('select coalesce(max(position) + 1, 0)::int as n from sms_messages where batch_id = $1', [
    batchId,
  ]);
  const params = [batchId];
  const rows = messages.map((m, i) => {
    params.push(m.student ?? null, n + i, m.name, m.phone, m.body);
    const p = params.length;
    return `($1, $${p - 4}, $${p - 3}, $${p - 2}, $${p - 1}, $${p})`;
  });
  await t.query(
    `insert into sms_messages (batch_id, student_id, position, name, phone, body)
     values ${rows.join(', ')}
     on conflict (batch_id, student_id) where student_id is not null do nothing`,
    params,
  );
}

/** All messages of a batch with the sender's name, in list order. */
const batchMessages = (q, batchId) =>
  q.query(
    `select m.*, u.name as sent_by_name from sms_messages m
     left join users u on u.id = m.sent_by
     where m.batch_id = $1 order by m.position`,
    [batchId],
  );

const messageToPublic = (m) => ({
  id: m.id,
  batch: m.batch_id,
  student: m.student_id,
  name: m.name,
  phone: m.phone,
  body: m.body,
  status: m.status,
  reason: m.reason,
  channel: m.channel,
  sentBy: m.sent_by_name ?? null,
  sentAt: m.sent_at,
});

/** "2026-11-16" → "16-11-2026" (the app's date style). */
const dmy = (iso) => iso.split('-').reverse().join('-');

/** Lists about one day (absent, reached, left, birthday): sendable only on the day they were made. */
const DAY_KINDS = ['absent', 'present', 'out', 'birthday'];
/** Other lists stay sendable this many days. */
const PENDING_DAYS = 2;

/** SQL: batch [b] can still be sent (India date for day lists). */
const sendableSql = (b = 'b') =>
  `(case when ${b}.kind in ('${DAY_KINDS.join("', '")}')
     then (${b}.created_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date
     else ${b}.created_at > now() - interval '${PENDING_DAYS} days' end)`;

/**
 * Marks unsent messages of lists that can no longer be sent as expired
 * (status dismissed, reason 'expired'): day lists after their day, others
 * after PENDING_DAYS. Runs every minute. Returns how many.
 */
async function expireOldSms() {
  const rows = await db.query(
    `update sms_messages m set status = 'dismissed', reason = 'expired', claimed_by = null, claimed_until = null
     from sms_batches b
     where b.id = m.batch_id and m.status in ('pending', 'failed') and not ${sendableSql('b')}
     returning m.id`,
  );
  return rows.length;
}

module.exports = {
  FEE_KINDS,
  DAY_KINDS,
  PENDING_DAYS,
  sendableSql,
  expireOldSms,
  findOrCreateBatch,
  addMessages,
  batchMessages,
  messageToPublic,
  dmy,
};
