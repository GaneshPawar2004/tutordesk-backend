const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { api, setup, teardown, auth, registerOwner } = require('./helpers');
const fp = require('../src/utils/fingerprint');

const SN = 'NFZ8240400324';
const { date: TODAY, time: NOW } = fp.nowIST();

const punch = (lines) =>
  api()
    .post(`/iclock/cdata.aspx?SN=${SN}&table=ATTLOG&Stamp=9999`)
    .set('Content-Type', 'text/plain')
    .send(lines.map(([pin, date, time]) => `${pin}\t${date} ${time}\t0\t1\t0\t0\t0`).join('\n') + '\n')
    .expect(200);

const poll = () => api().get(`/iclock/getrequest.aspx?SN=${SN}&INFO=Ver 8.0.4.3,129,155,4976,192.168.1.50`).expect(200);
const reply = (id, ret) =>
  api()
    .post(`/iclock/devicecmd.aspx?SN=${SN}`)
    .set('Content-Type', 'text/plain')
    .send(`ID=${id}&Return=${ret}&CMD=DATA\n`)
    .expect(200);
const commandIds = (text) => [...text.matchAll(/^C:(\d+):/gm)].map((m) => m[1]);

describe('fingerprint attendance', () => {
  let h;
  let class8;
  let class9;
  const st = {};

  before(async () => {
    await setup();
    const owner = await registerOwner('fp@example.com', '9000000001');
    h = auth(owner.token);
    class8 = (await api().post('/api/v1/classes').set(h).send({ name: 'Class 8' }).expect(201)).body.class;
    class9 = (await api().post('/api/v1/classes').set(h).send({ name: 'Class 9' }).expect(201)).body.class;
    const add = async (name, extra = {}) =>
      (await api().post(`/api/v1/classes/${class8.id}/students`).set(h).send({ name, ...extra }).expect(201)).body
        .student;
    st.rahul = await add('Rahul', { parentMobile: '9876543210' });
    st.priya = await add('Priya', { parentMobile: '9876543211' });
    st.amit = await add('Amit');
  });
  after(teardown);

  it('gives no Machine IDs before a machine is linked', () => {
    assert.equal(st.rahul.machineId, null);
  });

  it('only logs punches of a machine that is not linked', async () => {
    await punch([['1', '2026-11-01', '09:00:00']]);
    const res = await api().get('/api/v1/devices').set(h).expect(200);
    assert.deepEqual(res.body.devices, []);
    assert.equal(res.body.lastPunch, null);
  });

  it('links the machine but gives no IDs until it has reported its users', async () => {
    const res = await api().post('/api/v1/devices').set(h).send({ sn: SN.toLowerCase() }).expect(201);
    assert.equal(res.body.seen, true);
    assert.equal(res.body.devices[0].sn, SN);
    assert.equal(res.body.devices[0].ready, false);
    assert.equal(res.body.studentsWithoutId, 3);
    assert.equal(res.body.attendanceSms, 'absent');
    const sent = await api().post(`/api/v1/devices/${SN}/send-students`).set(h).expect(409);
    assert.equal(sent.body.error.code, 'MACHINE_NOT_READY');
  });

  it('warns when a typed serial number never called the server', async () => {
    const other = await registerOwner('fp3@example.com', '9000000003');
    const res = await api().post('/api/v1/devices').set(auth(other.token)).send({ sn: 'NFZ6240400324' }).expect(201);
    assert.equal(res.body.seen, false);
  });

  it('offers machines that are calling but not linked', async () => {
    await api().get('/iclock/getrequest.aspx?SN=ABC1234567').expect(200);
    const res = await api().get('/api/v1/devices').set(h).expect(200);
    assert.deepEqual(
      res.body.waitingMachines.map((m) => m.sn),
      ['ABC1234567'],
    );
  });

  it('learns the machine users and fingerprints, then numbers students around them', async () => {
    const res = await poll();
    assert.match(res.text, /^C:\d+:DATA QUERY USERINFO$/m);
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG&OpStamp=9999`)
      .set('Content-Type', 'text/plain')
      .send('USER PIN=1\tName=\tPri=0\nUSER PIN=3\tName=\tPri=0\nFP PIN=3\tFID=6\tSize=9\tValid=1\tTMP=AAAA\n')
      .expect(200);
    await reply(commandIds(res.text)[0], 0);
    const sent = (await api().post(`/api/v1/devices/${SN}/send-students`).set(h).expect(200)).body;
    assert.equal(sent.devices[0].ready, true);
    assert.equal(sent.queued, 3);
    const list = (await api().get('/api/v1/devices/students').set(h).expect(200)).body.students;
    assert.deepEqual(
      list.map((x) => [x.name, x.machineId, x.hasFinger]),
      [
        ['Rahul', 2, false],
        ['Priya', 4, false],
        ['Amit', 5, false],
      ],
    );
  });

  it('does not let another tuition link the same machine', async () => {
    const other = await registerOwner('fp2@example.com', '9000000002');
    await api().post('/api/v1/devices').set(auth(other.token)).send({ sn: SN }).expect(409);
  });

  it('numbers new students and keeps the ID of copies', async () => {
    const neha = (
      await api().post(`/api/v1/classes/${class8.id}/students`).set(h).send({ name: 'Neha' }).expect(201)
    ).body.student;
    assert.equal(neha.machineId, 6);
    st.neha = neha;
    await api()
      .post(`/api/v1/classes/${class8.id}/students/copy`)
      .set(h)
      .send({ to: class9.id, students: [st.rahul.id] })
      .expect(201);
    const copy = (await api().get(`/api/v1/classes/${class9.id}/students`).set(h).expect(200)).body.students[0];
    assert.equal(copy.machineId, 2);
  });

  it('refuses a Machine ID that belongs to another child', async () => {
    const res = await api().patch(`/api/v1/students/${st.amit.id}`).set(h).send({ machineId: 4 }).expect(409);
    assert.match(res.body.error.message, /Priya/);
  });

  it('does not send a student onto someone else on the machine without asking', async () => {
    await api().patch(`/api/v1/students/${st.amit.id}`).set(h).send({ machineId: 3 }).expect(200);
    let res = (await api().post(`/api/v1/devices/${SN}/send-students`).set(h).expect(200)).body;
    assert.equal(res.queued, 0);
    assert.deepEqual(res.clashes, [{ machineId: 3, name: 'Amit', hasFinger: true }]);
    res = (await api().post(`/api/v1/devices/${SN}/send-students`).set(h).send({ renumber: true }).expect(200)).body;
    assert.deepEqual(res.clashes, []);
    assert.equal(res.queued, 2); // Neha (6) and Amit (now 7)
    const amit = (await api().get(`/api/v1/students/${st.amit.id}`).set(h).expect(200)).body.student;
    assert.equal(amit.machineId, 7);
  });

  it('sends students to the machine, falling back to the newer command', async () => {
    let res = await poll();
    assert.match(res.text, /^C:\d+:DATA USER PIN=2\tName=Rahul\t/m);
    const ids = commandIds(res.text);
    assert.equal(ids.length, 5); // Rahul, Priya, Amit (5), Neha, Amit (7)
    await reply(ids[0], -1002); // firmware does not know "DATA USER"
    for (const id of ids.slice(1)) await reply(id, 0);
    res = await poll();
    assert.match(res.text, /^C:\d+:DATA UPDATE USERINFO PIN=2\tName=Rahul\t/m);
    await reply(commandIds(res.text)[0], 0);

    // Sending again only sends changes.
    assert.equal((await api().post(`/api/v1/devices/${SN}/send-students`).set(h).expect(200)).body.queued, 0);
    assert.equal((await poll()).text, 'OK');
  });

  it('notes fingerprints enrolled on the machine', async () => {
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG&OpStamp=9999`)
      .set('Content-Type', 'text/plain')
      .send(`OPLOG 6\t0\t${TODAY} 10:00:00\t2\t6\t0\t0\n`)
      .expect(200);
    const res = (await api().get('/api/v1/devices').set(h).expect(200)).body;
    assert.equal(res.studentsWithFinger, 2); // Rahul in both classes

    const students = (await api().get('/api/v1/devices/students').set(h).expect(200)).body.students;
    const priyaId = students.find((x) => x.name === 'Priya').machineId;
    // eSSL X2008 form: the enrolled ID comes first, then 0 ("OPLOG 6\t3\t…\t0").
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG&OpStamp=9999`)
      .set('Content-Type', 'text/plain')
      .send(`OPLOG 36\t${priyaId}\t${TODAY} 10:01:00\t0\t0\t0\t0\nOPLOG 6\t${priyaId}\t${TODAY} 10:01:01\t0\t0\t0\t0\n`)
      .expect(200);
    const after = (await api().get('/api/v1/devices').set(h).expect(200)).body;
    assert.equal(after.studentsWithFinger, 3);
  });

  it('marks a punch present in every class of the student, one SMS per child', async () => {
    await api().patch('/api/v1/devices/settings').set(h).send({ attendanceSms: 'both' }).expect(200);
    await punch([['2', TODAY, `${NOW}:05`]]);
    await punch([['2', TODAY, `${NOW}:05`]]); // sent again after network trouble

    for (const c of [class8, class9]) {
      const day = (await api().get(`/api/v1/classes/${c.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
      const r = day.records.find((x) => x.status === 'present' && x.source === 'machine');
      assert.ok(r, `present in ${c.name}`);
      assert.equal(r.punchedAt, NOW);
      assert.equal(day.savedBy, 'Fingerprint machine');
      assert.equal(day.version, 0);
    }
    const batches = (await api().get('/api/v1/sms/batches').set(h).expect(200)).body.batches;
    const present = batches.filter((b) => b.kind === 'present');
    assert.equal(present.length, 1);
    assert.equal(present[0].total, 1);
    const msgs = (await api().get(`/api/v1/sms/batches/${present[0].id}`).set(h).expect(200)).body.messages;
    assert.match(msgs[0].body, /^Dear Parent, Rahul \(Class 8\) reached at \d{1,2}:\d{2} (am|pm) on /);
  });

  it('sends waiting SMS to the student’s new number', async () => {
    await api().patch(`/api/v1/students/${st.rahul.id}`).set(h).send({ parentMobile: '9123456780' }).expect(200);
    const batch = (await api().get('/api/v1/sms/batches').set(h).expect(200)).body.batches.find(
      (b) => b.kind === 'present',
    );
    const msgs = (await api().get(`/api/v1/sms/batches/${batch.id}`).set(h).expect(200)).body.messages;
    assert.equal(msgs[0].phone, '9123456780');
  });

  it('does not mark absent before the cutoff or in classes without punches', async () => {
    const c10 = (await api().post('/api/v1/classes').set(h).send({ name: 'Class 10', cutoffTime: '00:00' }).expect(201))
      .body.class;
    assert.equal(c10.cutoffTime, '00:00');
    await api().post(`/api/v1/classes/${c10.id}/students`).set(h).send({ name: 'Zoya' }).expect(201);
    await api().patch(`/api/v1/classes/${class8.id}`).set(h).send({ cutoffTime: '23:59' }).expect(200);
    if (NOW < '23:59') assert.equal(await fp.runCutoffs(), 0);
    const day = (await api().get(`/api/v1/classes/${c10.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    assert.equal(day.saved, false);
  });

  it('marks unpunched students absent at the cutoff, once, with absence SMS', async () => {
    const renamed = await api().patch(`/api/v1/classes/${class8.id}`).set(h).send({ cutoffTime: '00:00' }).expect(200);
    assert.equal(renamed.body.class.name, 'Class 8');
    // Only students with a finger on the machine are marked absent: Amit and Neha have none yet.
    const ids = Object.fromEntries(
      (await api().get('/api/v1/devices/students').set(h).expect(200)).body.students.map((x) => [x.name, x.machineId]),
    );
    const day0 = (await api().get(`/api/v1/classes/${class8.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    assert.equal(day0.records.find((r) => r.student === st.amit.id).noFinger, true);
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG&OpStamp=9999`)
      .set('Content-Type', 'text/plain')
      .send(`OPLOG 6\t${ids.Amit}\t${TODAY} 10:02:00\t0\t0\t0\t0\nOPLOG 6\t${ids.Neha}\t${TODAY} 10:03:00\t0\t0\t0\t0\n`)
      .expect(200);
    assert.equal(await fp.runCutoffs(), 3); // Priya, Amit, Neha
    assert.equal(await fp.runCutoffs(), 0);

    const day = (await api().get(`/api/v1/classes/${class8.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    const byId = Object.fromEntries(day.records.map((r) => [r.student, r]));
    assert.equal(byId[st.rahul.id].status, 'present');
    for (const s of [st.priya, st.amit, st.neha]) {
      assert.equal(byId[s.id].status, 'absent');
      assert.equal(byId[s.id].source, 'auto');
    }
    assert.equal(day.version, 1);
    const absent = (await api().get('/api/v1/sms/batches').set(h).expect(200)).body.batches.find(
      (b) => b.kind === 'absent',
    );
    assert.equal(absent.total, 1); // only Priya has a number
  });

  it('refuses a save from a screen opened before the cutoff', async () => {
    await api()
      .put(`/api/v1/classes/${class8.id}/attendance`)
      .set(h)
      .send({ date: TODAY, version: 0, records: [{ student: st.priya.id, status: 'present' }] })
      .expect(409);
  });

  it('turns an auto-absent into late present on a later punch', async () => {
    await punch([['4', TODAY, '23:59:58']]);
    const day = (await api().get(`/api/v1/classes/${class8.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    const priya = day.records.find((r) => r.student === st.priya.id);
    assert.equal(priya.status, 'present');
    assert.equal(priya.late, true);
    assert.equal(priya.sms, 'dismissed');
  });

  it('never changes a teacher’s mark', async () => {
    const day = (await api().get(`/api/v1/classes/${class8.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    const records = day.records.map((r) => ({
      student: r.student,
      status: r.student === st.amit.id ? 'absent' : r.status,
    }));
    records.find((r) => r.student === st.neha.id).status = 'leave';
    const saved = (
      await api()
        .put(`/api/v1/classes/${class8.id}/attendance`)
        .set(h)
        .send({ date: TODAY, version: day.version, records })
        .expect(200)
    ).body;
    const by = Object.fromEntries(saved.records.map((r) => [r.student, r]));
    assert.equal(by[st.rahul.id].source, 'machine'); // unchanged by the teacher
    assert.equal(by[st.neha.id].source, 'manual');
    assert.equal(by[st.amit.id].source, 'auto'); // left as it was

    await punch([['6', TODAY, '23:59:59']]); // Neha punches, but the teacher marked leave
    const after = (await api().get(`/api/v1/classes/${class8.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    const neha = after.records.find((r) => r.student === st.neha.id);
    assert.equal(neha.status, 'leave');
    assert.equal(neha.punchedAt, '23:59');
  });

  it('lists punches of IDs no student has, and ignores very old punches', async () => {
    await punch([
      ['99', TODAY, '08:00:00'],
      ['4', '2020-01-01', '08:00:00'],
    ]);
    const res = (await api().get('/api/v1/devices').set(h).expect(200)).body;
    assert.deepEqual(res.unknownToday, [{ machineId: '99', time: '08:00' }]);
    assert.ok(res.punchedToday >= 4);
  });

  it('learns user IDs the machine uploads and skips them', async () => {
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG&Stamp=1`)
      .set('Content-Type', 'text/plain')
      .send('USER PIN=8\tName=OLD TEACHER\tPri=0\nFP PIN=8\tFID=0\tTMP=AAAA\n')
      .expect(200);
    const sam = (await api().post(`/api/v1/classes/${class8.id}/students`).set(h).send({ name: 'Sam' }).expect(201))
      .body.student;
    assert.equal(sam.machineId, 9); // 8 is on the machine already
  });

  it('deletes an old user from the machine, trying the other command form once', async () => {
    const db = require('../src/db');
    await db.query("insert into device_commands (sn, kind, pin) values ($1, 'delete', '8')", [SN]);
    let res = await poll();
    assert.match(res.text, /^C:\d+:DATA DELETE USERINFO PIN=8$/m); // machine uses the v3 form now
    await reply(commandIds(res.text)[0], -1002);
    res = await poll();
    assert.match(res.text, /^C:\d+:DATA DEL_USER PIN=8$/m);
    await reply(commandIds(res.text)[0], 0);
    assert.equal((await db.query("select 1 from device_users where sn = $1 and pin = '8'", [SN])).length, 0);
    assert.equal((await poll()).text, 'OK');
  });

  it('records arriving and leaving by each class’s out time, and tells parents if asked', async () => {
    const db = require('../src/db');
    const mk = async (name, cutoffTime, outTime) =>
      (await api().post('/api/v1/classes').set(h).send({ name, cutoffTime, outTime }).expect(201)).body.class;
    const morning = await mk('Morning batch', '08:00', '10:00');
    const evening = await mk('Evening batch', '17:00', '19:00');
    assert.equal(morning.outTime, '10:00');
    const add = async (c) =>
      (
        await api()
          .post(`/api/v1/classes/${c.id}/students`)
          .set(h)
          .send({ name: 'Kiran', parentMobile: '9811111111' })
          .expect(201)
      ).body.student;
    const km = await add(morning);
    const ke = await add(evening);
    assert.equal(km.machineId, ke.machineId); // one child, one finger
    await api().patch('/api/v1/devices/settings').set(h).send({ exitSms: true }).expect(200);
    assert.equal((await api().get('/api/v1/devices').set(h).expect(200)).body.exitSms, true);

    const id = String(km.machineId);
    const day = async (c) =>
      (await api().get(`/api/v1/classes/${c.id}/attendance?date=${TODAY}`).set(h).expect(200)).body;
    const rec = async (c, st) => (await day(c)).records.find((r) => r.student === st.id);

    await punch([[id, TODAY, '07:55:10']]);
    await punch([[id, TODAY, '07:56:00']]); // a second arriving punch changes nothing
    let r = await rec(morning, km);
    assert.equal(r.status, 'present');
    assert.equal(r.punchedAt, '07:55');
    assert.equal(r.outAt, null);
    assert.equal((await rec(evening, ke)).saved, false); // morning punch is not the evening class

    await punch([[id, TODAY, '10:02:00']]);
    await punch([[id, TODAY, '10:04:00']]); // first leaving punch counts
    r = await rec(morning, km);
    assert.equal(r.outAt, '10:02');
    assert.equal((await day(morning)).outTime, '10:00');
    assert.equal((await rec(evening, ke)).saved, false);

    await punch([[id, TODAY, '16:50:00']]);
    await punch([[id, TODAY, '19:05:00']]);
    r = await rec(evening, ke);
    assert.equal(r.punchedAt, '16:50');
    assert.equal(r.outAt, '19:05');
    assert.equal((await rec(morning, km)).outAt, '10:02');

    const sms = await db.query(
      `select m.body from sms_messages m join sms_batches b on b.id = m.batch_id
       where b.dedupe_key = $1 order by m.body`,
      [`out:${TODAY}`],
    );
    assert.equal(sms.length, 2);
    assert.match(sms[0].body, /Kiran \(Evening batch\) left at 7:05 pm/);
    assert.match(sms[1].body, /Kiran \(Morning batch\) left at 10:02 am/);

    // A teacher's later save keeps the punch times.
    const d = await day(evening);
    await api()
      .put(`/api/v1/classes/${evening.id}/attendance`)
      .set(h)
      .send({ date: TODAY, version: d.version, records: d.records.map((x) => ({ student: x.student, status: x.status })) })
      .expect(200);
    assert.equal((await rec(evening, ke)).outAt, '19:05');
  });

  it('sends every punch to classes without times', () => {
    const rows = [
      { id: 'a', cutoff_time: null, out_time: null },
      { id: 'b', cutoff_time: null, out_time: null },
    ];
    assert.deepEqual(fp.classesForPunch(rows, '09:00').map((x) => x.id), ['a', 'b']);
    const timed = [
      { id: 'm', cutoff_time: '08:00', out_time: '10:00' },
      { id: 'e', cutoff_time: '17:00', out_time: null },
      { id: 'x', cutoff_time: null, out_time: null },
    ];
    assert.deepEqual(fp.classesForPunch(timed, '13:29').map((x) => x.id), ['m', 'x']);
    assert.deepEqual(fp.classesForPunch(timed, '13:31').map((x) => x.id), ['e', 'x']);
  });
});
