const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { api, setup, teardown, auth, registerOwner } = require('./helpers');
const fp = require('../src/utils/fingerprint');

const SN = 'STAFF00000001';
const { date: TODAY } = fp.nowIST();
const MONTH = TODAY.slice(0, 7);

const poll = () => api().get(`/iclock/getrequest.aspx?SN=${SN}`).expect(200);
const reply = (id) =>
  api().post(`/iclock/devicecmd.aspx?SN=${SN}`).set('Content-Type', 'text/plain').send(`ID=${id}&Return=0&CMD=DATA\n`);
const commandIds = (text) => [...text.matchAll(/^C:(\d+):/gm)].map((m) => m[1]);
const punch = (lines) =>
  api()
    .post(`/iclock/cdata.aspx?SN=${SN}&table=ATTLOG&Stamp=9999`)
    .set('Content-Type', 'text/plain')
    .send(lines.map(([pin, date, time]) => `${pin}\t${date} ${time}\t0\t1\t0\t0\t0`).join('\n') + '\n')
    .expect(200);

describe('teacher attendance', () => {
  let h;
  let teacher;

  before(async () => {
    await setup();
    const owner = await registerOwner('staffatt@example.com', '9000000011');
    h = auth(owner.token);
    teacher = (
      await api()
        .post('/api/v1/users')
        .set(h)
        .send({ name: 'Meena Joshi', email: 'meena@example.com', password: 'secret1' })
        .expect(201)
    ).body.user;
    const c = (await api().post('/api/v1/classes').set(h).send({ name: 'Class 8' }).expect(201)).body.class;
    await api().post(`/api/v1/classes/${c.id}/students`).set(h).send({ name: 'Rahul' }).expect(201);
  });
  after(teardown);

  it('needs a ready machine before sending teachers', async () => {
    const res = await api().post('/api/v1/staff-attendance/send').set(h).expect(409);
    assert.equal(res.body.error.code, 'MACHINE_NOT_READY');
    const rep = (await api().get('/api/v1/staff-attendance').set(h).expect(200)).body;
    assert.equal(rep.month, MONTH);
    assert.equal(rep.machine, null);
    assert.deepEqual(
      rep.staff.map((x) => [x.name, x.role, x.machineId]),
      [
        ['Asha Patil', 'owner', null],
        ['Meena Joshi', 'staff', null],
      ],
    );
  });

  it('gives teachers IDs from 9001 and sends them to the machine', async () => {
    await api().get(`/iclock/getrequest.aspx?SN=${SN}`).expect(200);
    await api().post('/api/v1/devices').set(h).send({ sn: SN }).expect(201);
    const q = await poll();
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG`)
      .set('Content-Type', 'text/plain')
      .send('USER PIN=9001\tName=OLD\tPri=0\n')
      .expect(200);
    await reply(commandIds(q.text)[0]);

    const res = (await api().post('/api/v1/staff-attendance/send').set(h).expect(200)).body;
    assert.equal(res.queued, 2);
    assert.equal(res.waiting, 2);
    assert.deepEqual(
      res.staff.map((x) => [x.name, x.machineId, x.onMachine]),
      [
        ['Asha Patil', 9002, true], // 9001 is someone else on the machine
        ['Meena Joshi', 9003, true],
      ],
    );
    const cmds = await poll();
    assert.match(cmds.text, /DATA USER PIN=9002\tName=Asha Patil\t/);
    assert.match(cmds.text, /DATA USER PIN=9003\tName=Meena Joshi\t/);
    for (const id of commandIds(cmds.text)) await reply(id);
    // Sending again sends nothing new.
    assert.equal((await api().post('/api/v1/staff-attendance/send').set(h).expect(200)).body.queued, 0);
  });

  it('keeps student and teacher Machine IDs apart', async () => {
    const c = (await api().get('/api/v1/classes').set(h).expect(200)).body.classes[0];
    const kiran = (await api().post(`/api/v1/classes/${c.id}/students`).set(h).send({ name: 'Kiran' }).expect(201)).body
      .student;
    assert.ok(kiran.machineId < 9001); // students stay below the teachers' numbers
    const res = await api()
      .patch(`/api/v1/staff-attendance/${teacher.id}`)
      .set(h)
      .send({ machineId: kiran.machineId })
      .expect(409);
    assert.equal(res.body.error.code, 'DUPLICATE_MACHINE_ID');
    await api().post(`/api/v1/classes/${c.id}/students`).set(h).send({ name: 'Priya', machineId: 9003 }).expect(409);
  });

  it('reports first punch as in and the last (15+ minutes later) as out, per day and month', async () => {
    const day1 = `${MONTH}-01`;
    await punch([
      ['9003', day1, '16:55:00'],
      ['9003', day1, '16:56:00'], // double punch
      ['9003', day1, '19:10:00'],
      ['9003', TODAY, '16:58:00'],
      ['9003', TODAY, '17:05:00'], // only 7 minutes later: not out yet
    ]);
    const rep = (await api().get(`/api/v1/staff-attendance?month=${MONTH}`).set(h).expect(200)).body;
    const meena = rep.staff.find((x) => x.name === 'Meena Joshi');
    const first = meena.days.find((d) => d.date === day1);
    assert.deepEqual(first, { date: day1, in: '16:55', out: '19:10', minutes: 135, leave: null, shifts: null, extra: [] });
    assert.equal(meena.today.in, '16:58');
    assert.equal(meena.today.out, null);
    assert.equal(meena.daysPresent, TODAY === day1 ? 1 : 2);
    // A teacher punch marks no student.
    const other = rep.staff.find((x) => x.name === 'Asha Patil');
    assert.equal(other.daysPresent, 0);
    assert.equal(other.today, null);
  });

  it('shows earlier months and refuses a bad month', async () => {
    const rep = (await api().get('/api/v1/staff-attendance?month=2020-01').set(h).expect(200)).body;
    assert.equal(rep.staff.find((x) => x.name === 'Meena Joshi').daysPresent, 0);
    await api().get('/api/v1/staff-attendance?month=2020-13').set(h).expect(400);
  });

  it('is for the owner only', async () => {
    const login = await api()
      .post('/api/v1/auth/login')
      .send({ identifier: 'meena@example.com', password: 'secret1' })
      .expect(200);
    await api().get('/api/v1/staff-attendance').set(auth(login.body.token)).expect(403);
  });
});
