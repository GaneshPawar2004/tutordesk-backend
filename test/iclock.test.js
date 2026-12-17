const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { api, setup, teardown } = require('./helpers');

const ADMIN = { 'x-admin-key': 'test-admin-key' };
const SN = 'NFZ8240400324';

describe('fingerprint machine (ADMS) test endpoint', () => {
  before(setup);
  after(teardown);

  it('answers the handshake with options', async () => {
    const res = await api().get(`/iclock/cdata?SN=${SN}&options=all&pushver=2.4.1`).expect(200);
    assert.match(res.text, new RegExp(`GET OPTION FROM: ${SN}`));
    assert.match(res.text, /TransFlag=/);
    // Whole hours + a Date header 30 min ahead = India time on the machine.
    assert.match(res.text, /^TimeZone=5$/m);
    const ahead = Date.parse(res.headers.date) - Date.now();
    assert.ok(ahead > 29 * 60 * 1000 && ahead <= 30 * 60 * 1000, `Date is ${ahead} ms ahead`);
  });

  it('accepts punches as plain text and counts them', async () => {
    const body = '45\t2026-12-09 09:58:12\t0\t1\t0\t0\t0\n46\t2026-12-09 09:59:40\t0\t1\t0\t0\t0\n';
    const res = await api()
      .post(`/iclock/cdata?SN=${SN}&table=ATTLOG&Stamp=9999`)
      .set('Content-Type', 'text/plain')
      .send(body)
      .expect(200);
    assert.equal(res.text, 'OK: 2');
  });

  it('never stores fingerprint templates', async () => {
    await api()
      .post(`/iclock/cdata.aspx?SN=${SN}&table=OPERLOG&OpStamp=9999`)
      .set('Content-Type', 'text/plain')
      .send('FP PIN=917\tFID=6\tSize=1156\tValid=1\tTMP=SiFTUzIxAAADYmAE\n')
      .expect(200);
    const res = await api().get('/api/v1/admin/device-log?limit=1').set(ADMIN).expect(200);
    assert.equal(res.body.log[0].body, 'FP PIN=917\tFID=6\tSize=1156\tValid=1\tTMP=[removed]\n');
    assert.equal(res.body.log[0].path, '/cdata.aspx');
  });

  it('has no commands for the machine', async () => {
    const res = await api().get(`/iclock/getrequest?SN=${SN}`).expect(200);
    assert.equal(res.text, 'OK');
  });

  it('shows the log to the admin only', async () => {
    await api().get('/api/v1/admin/device-log').expect(401);
    const res = await api().get('/api/v1/admin/device-log').set(ADMIN).expect(200);
    assert.equal(res.body.log.length, 4);
    assert.equal(res.body.log[0].path, '/getrequest');
    const punches = res.body.log.find((r) => r.query.includes('ATTLOG'));
    assert.equal(punches.sn, SN);
    assert.match(punches.body, /^45\t2026-12-09 09:58:12/);
  });
});
