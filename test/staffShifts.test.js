const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { api, setup, teardown, auth, registerOwner } = require('./helpers');
const db = require('../src/db');
const fp = require('../src/utils/fingerprint');
const push = require('../src/utils/push');
const { matchShifts, runStaffAlerts } = require('../src/utils/staffDays');

const SN = 'SHIFT0000001';
const { date: TODAY } = fp.nowIST();
const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
// A month before this one, so every day in it is in the past.
const PREV = addDays(`${TODAY.slice(0, 7)}-01`, -1).slice(0, 7);
const D10 = `${PREV}-10`;
const D11 = `${PREV}-11`;
const D12 = `${PREV}-12`;
const D13 = `${PREV}-13`;
const ALL_DAYS = [1, 2, 3, 4, 5, 6, 7];

const poll = () => api().get(`/iclock/getrequest.aspx?SN=${SN}`).expect(200);
const reply = (id) =>
  api().post(`/iclock/devicecmd.aspx?SN=${SN}`).set('Content-Type', 'text/plain').send(`ID=${id}&Return=0&CMD=DATA\n`);
const commandIds = (text) => [...text.matchAll(/^C:(\d+):/gm)].map((m) => m[1]);
const punch = (lines) =>
  api()
    .post(`/iclock/cdata.aspx?SN=${SN}&table=ATTLOG&Stamp=9999`)
    .set('Content-Type', 'text/plain')
    .send(lines.map(([pin, date, time]) => `${pin}\t${date} ${time}:00\t0\t1\t0\t0\t0`).join('\n') + '\n')
    .expect(200);

describe('matching punches to shifts', () => {
  const shifts = [
    { id: 'm', start: '07:00', end: '10:00' },
    { id: 'e', start: '17:00', end: '20:00' },
  ];
  it('pairs in/out per shift and skips double punches', () => {
    const { slots, extra } = matchShifts(shifts, ['06:52', '06:55', '10:05', '16:58', '20:10']);
    assert.deepEqual(slots.get('m'), { in: '06:52', out: '10:05' });
    assert.deepEqual(slots.get('e'), { in: '16:58', out: '20:10' });
    assert.deepEqual(extra, []);
  });
  it('a single punch is In in the first half, Out in the second; far punches are extra', () => {
    const { slots, extra } = matchShifts(shifts, ['07:30', '19:50', '13:30']);
    assert.deepEqual(slots.get('m'), { in: '07:30', out: null });
    assert.deepEqual(slots.get('e'), { in: null, out: '19:50' });
    assert.deepEqual(extra, ['13:30']);
  });
});

describe('teacher shifts, leave, my attendance and alerts', () => {
  let h;
  let owner;
  let meena;
  let meenaH;
  let thakur;
  let pushed = [];

  const rep = async (month = PREV) => (await api().get(`/api/v1/staff-attendance?month=${month}`).set(h).expect(200)).body;
  const person = (r, name) => r.staff.find((x) => x.name === name);

  before(async () => {
    await setup();
    owner = await registerOwner('shifts@example.com', '9000000031');
    h = auth(owner.token);
    meena = (
      await api()
        .post('/api/v1/users')
        .set(h)
        .send({ name: 'Meena Joshi', email: 'meena2@example.com', password: 'secret1' })
        .expect(201)
    ).body.user;
    meenaH = auth(
      (await api().post('/api/v1/auth/login').send({ identifier: 'meena2@example.com', password: 'secret1' }).expect(200)).body
        .token,
    );
    await api().post('/api/v1/staff-attendance/people').set(h).send({ name: 'Thakur Madam' }).expect(201);
    thakur = person(await rep(), 'Thakur Madam');
    // Ready machine; teachers get IDs 9001 (owner), 9002 (Meena), 9003 (Thakur).
    await poll();
    await api().post('/api/v1/devices').set(h).send({ sn: SN }).expect(201);
    const q = await poll();
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG`)
      .set('Content-Type', 'text/plain')
      .send('USER PIN=1\tName=\tPri=0\n')
      .expect(200);
    await reply(commandIds(q.text)[0]);
    await api().post('/api/v1/staff-attendance/send').set(h).expect(200);
    push.setSender(async (token, msg) => {
      pushed.push({ token, ...msg });
      return true;
    });
  });
  after(async () => {
    push.setSender(null);
    await teardown();
  });

  const morning = { name: 'Morning', start: '07:00', end: '10:00', inUntil: '07:15', outAfter: '10:15', days: ALL_DAYS };
  const evening = { name: 'Evening', start: '17:00', end: '20:00', inUntil: '17:10', outAfter: '20:15', days: ALL_DAYS };

  it('adds shifts and refuses bad or overlapping ones', async () => {
    const add = (id, body) => api().post(`/api/v1/staff-attendance/${id}/shifts`).set(h).send(body);
    await add(meena.id, morning).expect(201);
    const r = (await add(meena.id, evening).expect(201)).body;
    assert.deepEqual(
      person(r, 'Meena Joshi').shifts.map((x) => [x.name, x.start, x.end, x.inUntil]),
      [
        ['Morning', '07:00', '10:00', '07:15'],
        ['Evening', '17:00', '20:00', '17:10'],
      ],
    );
    const clash = await add(meena.id, { ...morning, name: 'Extra', start: '09:00', end: '11:00', inUntil: '09:10', outAfter: '11:00' }).expect(409);
    assert.equal(clash.body.error.code, 'SHIFT_OVERLAP');
    await add(meena.id, { ...morning, end: '06:00' }).expect(400);
    await add(meena.id, { ...morning, inUntil: '06:30' }).expect(400);
    await add('00000000-0000-0000-0000-000000000000', morning).expect(404);
    // Same morning shift for Thakur Madam (no login).
    const shiftId = person(r, 'Meena Joshi').shifts[0].id;
    const copy = (await api().post(`/api/v1/staff-attendance/shifts/${shiftId}/copy`).set(h).send({ personIds: [thakur.id] }).expect(200)).body;
    assert.deepEqual(copy.copied, ['Thakur Madam']);
    // Shifts count from the day they were made: move them back for the past-month checks.
    await db.query("update staff_shifts set created_at = '2020-01-01'");
  });

  it('matches punches to shifts: late, no out, absent, leave, holiday', async () => {
    await punch([
      ['9002', D10, '07:32'], // late
      ['9002', D10, '07:33'], // double
      ['9002', D10, '10:02'],
      ['9002', D10, '16:58'], // evening in, no out
      ['9002', D11, '06:55'],
      ['9002', D11, '09:30'], // left early
    ]);
    await api().post('/api/v1/staff-attendance/leave').set(h).send({ date: D12, personId: meena.id }).expect(201);
    await api().post('/api/v1/staff-attendance/leave').set(h).send({ date: D13 }).expect(201);
    const r = await rep();
    assert.ok(r.holidays.includes(D13));
    const m = person(r, 'Meena Joshi');
    const day = (d) => m.days.find((x) => x.date === d);
    const brief = (d) => day(d).shifts.map((x) => [x.name, x.in, x.out, x.status, x.lateMinutes, x.earlyMinutes]);
    assert.deepEqual(brief(D10), [
      ['Morning', '07:32', '10:02', 'done', 32, 0],
      ['Evening', '16:58', null, 'no_out', 0, 0],
    ]);
    assert.equal(day(D10).minutes, 150);
    assert.deepEqual(brief(D11), [
      ['Morning', '06:55', '09:30', 'done', 0, 30],
      ['Evening', null, null, 'absent', 0, 0],
    ]);
    assert.equal(day(D12).leave, 'leave');
    assert.deepEqual(day(D12).shifts.map((x) => x.status), ['leave', 'leave']);
    assert.equal(day(D13).leave, 'holiday');
    assert.equal(m.lateCount, 1);
    assert.equal(m.earlyCount, 1);
    assert.equal(m.noOutCount, 1);
    assert.ok(m.absentCount >= 1);
    // Leave can be taken back.
    await api().delete(`/api/v1/staff-attendance/leave?date=${D12}&personId=${meena.id}`).set(h).expect(200);
    assert.equal(person(await rep(), 'Meena Joshi').days.find((x) => x.date === D12).leave, null);
  });

  it('a teacher sees only their own attendance and cannot change shifts', async () => {
    const mine = (await api().get(`/api/v1/me/attendance?month=${PREV}`).set(meenaH).expect(200)).body;
    assert.equal(mine.me.name, 'Meena Joshi');
    assert.equal(mine.staff, undefined);
    assert.equal(mine.me.days.find((x) => x.date === D10).shifts[0].lateMinutes, 32);
    await api().get('/api/v1/staff-attendance').set(meenaH).expect(403);
    await api().post(`/api/v1/staff-attendance/${meena.id}/shifts`).set(meenaH).send(evening).expect(403);
  });

  it('sends no-in, late and no-out alerts once, to the teacher and the owner', async () => {
    await api().post('/api/v1/me/push-token').set(meenaH).send({ token: 'meena-phone-token' }).expect(200);
    await api().post('/api/v1/me/push-token').set(h).send({ token: 'owner-phone-token' }).expect(200);
    await poll(); // machine online
    const at = (time) => runStaffAlerts({ date: TODAY, time });

    pushed = [];
    assert.equal(await at('07:10'), 0); // still allowed to check in
    assert.equal(await at('07:16'), 2); // Meena + Thakur Madam
    const byToken = (t) => pushed.filter((p) => p.token === t).map((p) => p.title);
    assert.deepEqual(byToken('meena-phone-token'), ['You have not punched in']);
    assert.deepEqual(byToken('owner-phone-token').sort(), [
      'Meena Joshi has not punched in yet',
      'Thakur Madam has not punched in yet',
    ]);
    assert.equal(await at('07:17'), 0); // once only

    await punch([['9002', TODAY, '07:32']]);
    pushed = [];
    assert.equal(await at('07:33'), 1);
    assert.deepEqual(pushed.map((p) => [p.token, p.title]), [['owner-phone-token', 'Meena Joshi came late']]);
    assert.match(pushed[0].body, /7:32 AM.*32 min late/);

    pushed = [];
    assert.equal(await at('10:16'), 1);
    assert.deepEqual(byToken('meena-phone-token'), ['You forgot to punch out']);
    assert.deepEqual(byToken('owner-phone-token'), ['Meena Joshi has not punched out']);

    // Saved for the bell list too.
    const n = (await api().get('/api/v1/me/notifications').set(meenaH).expect(200)).body;
    assert.deepEqual(
      n.notifications.map((x) => x.title),
      ['You forgot to punch out', 'You have not punched in'],
    );
    assert.equal(n.unread, 2);
    await api().post('/api/v1/me/notifications/read').set(meenaH).expect(200);
    assert.equal((await api().get('/api/v1/me/notifications').set(meenaH).expect(200)).body.unread, 0);
  });

  it('no alerts on leave, on holidays, when switched off, or when the machine is offline', async () => {
    await db.query('delete from staff_alerts');
    await db.query("delete from punches where date = $1", [TODAY]);
    pushed = [];
    // Evening shift (only Meena has one): Meena on leave today.
    await api().post('/api/v1/staff-attendance/leave').set(h).send({ date: TODAY, personId: meena.id }).expect(201);
    assert.equal(await runStaffAlerts({ date: TODAY, time: '17:20' }), 0);
    await api().delete(`/api/v1/staff-attendance/leave?date=${TODAY}&personId=${meena.id}`).set(h).expect(200);

    // Teacher alerts off: only the owner is told.
    await api().put('/api/v1/staff-attendance/settings').set(h).send({ notifyTeacher: false }).expect(200);
    assert.equal(await runStaffAlerts({ date: TODAY, time: '17:20' }), 1);
    assert.deepEqual(pushed.map((p) => p.token), ['owner-phone-token']);
    const r = await rep(TODAY.slice(0, 7));
    assert.deepEqual(r.settings, { notifyTeacher: false, notifyOwner: true, notifyLate: true });

    // Machine offline (internet down): nobody is told.
    await db.query('delete from staff_alerts');
    await db.query("update devices set last_seen_at = now() - interval '1 hour'");
    assert.equal(await runStaffAlerts({ date: TODAY, time: '17:20' }), 0);
    await poll();

    // Holiday.
    await api().post('/api/v1/staff-attendance/leave').set(h).send({ date: TODAY }).expect(201);
    assert.equal(await runStaffAlerts({ date: TODAY, time: '17:20' }), 0);
  });

  it('removing a teacher without login removes their shifts', async () => {
    await api().delete(`/api/v1/staff-attendance/people/${thakur.id}`).set(h).expect(200);
    assert.equal((await db.one('select count(*)::int as n from staff_shifts where person_id = $1', [thakur.id])).n, 0);
  });
});
