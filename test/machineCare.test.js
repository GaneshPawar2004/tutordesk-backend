const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { api, setup, teardown, auth, registerOwner } = require('./helpers');
const db = require('../src/db');
const fp = require('../src/utils/fingerprint');
const { expireOldSms } = require('../src/utils/smsQueue');

const SN = 'CARE00000001';
const { date: TODAY } = fp.nowIST();

const poll = () => api().get(`/iclock/getrequest.aspx?SN=${SN}`).expect(200);
const reply = (id, ret = 0) =>
  api()
    .post(`/iclock/devicecmd.aspx?SN=${SN}`)
    .set('Content-Type', 'text/plain')
    .send(`ID=${id}&Return=${ret}&CMD=DATA\n`)
    .expect(200);
const upload = (body) =>
  api().post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG`).set('Content-Type', 'text/plain').send(body).expect(200);
const commandIds = (text) => [...text.matchAll(/^C:(\d+):/gm)].map((m) => m[1]);
const punch = (lines) =>
  api()
    .post(`/iclock/cdata.aspx?SN=${SN}&table=ATTLOG&Stamp=9999`)
    .set('Content-Type', 'text/plain')
    .send(lines.map(([pin, date, time]) => `${pin}\t${date} ${time}\t0\t1\t0\t0\t0`).join('\n') + '\n')
    .expect(200);
/** Polls once and answers every command in it with OK; returns the commands' text. */
const pollAndAnswer = async () => {
  const text = (await poll()).text;
  for (const id of commandIds(text)) await reply(id);
  return text;
};
/** Answers every waiting command with OK. */
const drain = async () => {
  while ((await pollAndAnswer()) !== 'OK');
};

describe('machine care: expiring SMS, unknown IDs, refresh, clean-up, teachers without login', () => {
  let h;
  let c8;
  const st = {};

  before(async () => {
    await setup();
    const owner = await registerOwner('care@example.com', '9000000021');
    h = auth(owner.token);
    c8 = (await api().post('/api/v1/classes').set(h).send({ name: 'Class 8' }).expect(201)).body.class;
    // Ready machine that already has an old user 7 (with a finger) and 8.
    await poll();
    await api().post('/api/v1/devices').set(h).send({ sn: SN }).expect(201);
    const q = await poll();
    await upload('USER PIN=7\tName=\tPri=0\nUSER PIN=8\tName=\tPri=0\nFP PIN=7\tFID=6\tSize=9\tValid=1\tTMP=AA\n');
    await reply(commandIds(q.text)[0]);
    const add = async (name, extra = {}) =>
      (await api().post(`/api/v1/classes/${c8.id}/students`).set(h).send({ name, ...extra }).expect(201)).body.student;
    st.rahul = await add('Rahul', { parentMobile: '9876543210' });
    st.kiran = await add('Kiran', { parentMobile: '9876543211' });
    await api().post(`/api/v1/devices/${SN}/send-students`).set(h).expect(200);
    await drain();
  });
  after(teardown);

  it('expires day lists (absent) after their day, other lists after 2 days', async () => {
    const mk = async (kind, key, hoursAgo) => {
      const b = await db.one(
        `insert into sms_batches (institute_id, kind, title, dedupe_key, created_at)
         values ((select institute_id from classes where id = $1), $2, $2, $3, now() - make_interval(hours => $4)) returning id`,
        [c8.id, kind, key, hoursAgo],
      );
      await db.query(
        "insert into sms_messages (batch_id, position, name, phone, body) values ($1, 0, 'Rahul', '9876543210', 'x')",
        [b.id],
      );
      return b.id;
    };
    const oldAbsent = await mk('absent', 'absent:old', 30);
    const oldFees = await mk('fees', 'fees:old', 30);
    const todayAbsent = await mk('absent', 'absent:today', 0);
    assert.ok((await expireOldSms()) >= 1);
    const status = (id) => db.one('select status, reason from sms_messages where batch_id = $1', [id]);
    assert.deepEqual(await status(oldAbsent), { status: 'dismissed', reason: 'expired' });
    assert.equal((await status(oldFees)).status, 'pending'); // fee reminders: 2 days
    assert.equal((await status(todayAbsent)).status, 'pending');
    const lists = (await api().get('/api/v1/sms/batches').set(h).expect(200)).body.batches;
    const old = lists.find((b) => b.id === oldAbsent);
    assert.equal(old.expired, true);
    assert.equal(old.remaining, 0);
    assert.equal(lists.find((b) => b.id === todayAbsent).remaining, 1);
  });

  it('lists IDs nobody has and links one to a student (marks their punches, writes the name)', async () => {
    await punch([['165', TODAY, '07:55:00']]);
    let unknown = (await api().get('/api/v1/devices/unknown').set(h).expect(200)).body.unknown;
    assert.deepEqual(
      unknown.map((u) => [u.machineId, u.punches, u.lastTime]),
      [['165', 1, '07:55']],
    );
    const oldId = st.kiran.machineId;
    const res = (
      await api().post('/api/v1/devices/link').set(h).send({ machineId: 165, studentId: st.kiran.id }).expect(200)
    ).body;
    assert.equal(res.linked, 'Kiran');
    assert.equal(res.punchesApplied, 1);
    const day = (await api().get(`/api/v1/classes/${c8.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    const kiran = day.records.find((r) => r.student === st.kiran.id);
    assert.equal(kiran.status, 'present');
    assert.equal(kiran.punchedAt, '07:55');
    const cmds = await pollAndAnswer();
    assert.match(cmds, /DATA USER PIN=165\tName=Kiran\t/);
    assert.ok(cmds.includes(`DEL_USER PIN=${oldId}\n`)); // old Kaksha ID off the machine
    unknown = (await api().get('/api/v1/devices/unknown').set(h).expect(200)).body.unknown;
    assert.equal(unknown.length, 0);
    // An ID someone else has is refused.
    await api().post('/api/v1/devices/link').set(h).send({ machineId: 165, studentId: st.rahul.id }).expect(409);
  });

  it('lists old users on the machine and deletes chosen ones, never a student’s', async () => {
    const users = (await api().get(`/api/v1/devices/${SN}/other-users`).set(h).expect(200)).body.users;
    assert.deepEqual(
      users.map((u) => [u.machineId, u.hasFinger]),
      [
        ['7', true],
        ['8', false],
      ],
    );
    const refused = await api()
      .post(`/api/v1/devices/${SN}/delete-users`)
      .set(h)
      .send({ machineIds: ['8', '165'] })
      .expect(409);
    assert.equal(refused.body.error.code, 'MACHINE_ID_IN_USE');
    const ok = (await api().post(`/api/v1/devices/${SN}/delete-users`).set(h).send({ machineIds: ['8'] }).expect(200))
      .body;
    assert.equal(ok.queued, 1);
    assert.ok((await pollAndAnswer()).includes('DEL_USER PIN=8\n'));
    const left = (await api().get(`/api/v1/devices/${SN}/other-users`).set(h).expect(200)).body.users;
    assert.deepEqual(
      left.map((u) => u.machineId),
      ['7'],
    );
  });

  it('takes a deleted student off the machine, but not while a copy still has the ID', async () => {
    const c9 = (await api().post('/api/v1/classes').set(h).send({ name: 'Class 9' }).expect(201)).body.class;
    const copy = (
      await api()
        .post(`/api/v1/classes/${c9.id}/students`)
        .set(h)
        .send({ name: 'Rahul', parentMobile: '9876543210' })
        .expect(201)
    ).body.student;
    assert.equal(copy.machineId, st.rahul.machineId);
    await api().delete(`/api/v1/students/${copy.id}`).set(h).expect(204);
    assert.equal((await poll()).text, 'OK'); // Rahul is still in Class 8
    await api().delete(`/api/v1/students/${st.rahul.id}`).set(h).expect(204);
    assert.ok((await pollAndAnswer()).includes(`DEL_USER PIN=${st.rahul.machineId}\n`));
  });

  it('asks the machine for its users once a day and forgets IDs deleted there', async () => {
    assert.equal(await fp.queueDailyRefresh(), 0); // asked when linked (within 24 hours)
    await db.query("update device_commands set created_at = now() - interval '25 hours' where sn = $1", [SN]);
    assert.equal(await fp.queueDailyRefresh(), 1);
    assert.equal(await fp.queueDailyRefresh(), 0);
    const q = await poll();
    assert.match(q.text, /DATA QUERY USERINFO/);
    // User 7 was deleted on the machine; Kiran (165) is there and now has a finger.
    await upload('USER PIN=165\tName=Kiran\tPri=0\nFP PIN=165\tFID=6\tSize=9\tValid=1\tTMP=AA\n');
    await reply(commandIds(q.text)[0]);
    const users = (await api().get(`/api/v1/devices/${SN}/other-users`).set(h).expect(200)).body.users;
    assert.equal(users.length, 0);
    const list = (await api().get('/api/v1/devices/students').set(h).expect(200)).body.students;
    assert.equal(list.find((x) => x.name === 'Kiran').hasFinger, true);
  });

  it('adds teachers without a login, sends them, and removes them', async () => {
    let rep = (await api().post('/api/v1/staff-attendance/people').set(h).send({ name: 'Thakur Madam' }).expect(201))
      .body;
    let t = rep.staff.find((x) => x.name === 'Thakur Madam');
    assert.equal(t.hasLogin, false);
    assert.equal(t.machineId, null);
    rep = (await api().post('/api/v1/staff-attendance/send').set(h).expect(200)).body;
    t = rep.staff.find((x) => x.name === 'Thakur Madam');
    assert.ok(t.machineId >= 9001);
    assert.ok((await pollAndAnswer()).includes(`DATA USER PIN=${t.machineId}\tName=Thakur Madam\t`));
    // Her own number from the machine, and her punch counts.
    await api().patch(`/api/v1/staff-attendance/${t.id}`).set(h).send({ machineId: 170 }).expect(200);
    await punch([['170', TODAY, '07:10:00']]);
    rep = (await api().get('/api/v1/staff-attendance').set(h).expect(200)).body;
    assert.equal(rep.staff.find((x) => x.name === 'Thakur Madam').today.in, '07:10');
    // A student cannot take her number.
    const kiran = (await api().get('/api/v1/devices/students').set(h).expect(200)).body.students[0];
    await api().post('/api/v1/devices/link').set(h).send({ machineId: 170, studentId: kiran.id }).expect(409);
    rep = (await api().delete(`/api/v1/staff-attendance/people/${t.id}`).set(h).expect(200)).body;
    assert.equal(
      rep.staff.some((x) => x.name === 'Thakur Madam'),
      false,
    );
    assert.ok((await pollAndAnswer()).includes('DEL_USER PIN=170\n'));
  });
});
