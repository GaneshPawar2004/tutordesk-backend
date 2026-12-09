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

  it('has no commands for the machine', async () => {
    const res = await api().get(`/iclock/getrequest?SN=${SN}`).expect(200);
    assert.equal(res.text, 'OK');
  });

  it('shows the log to the admin only', async () => {
    await api().get('/api/v1/admin/device-log').expect(401);
    const res = await api().get('/api/v1/admin/device-log').set(ADMIN).expect(200);
    assert.equal(res.body.log.length, 3);
    assert.equal(res.body.log[0].path, '/getrequest');
    assert.equal(res.body.log[1].sn, SN);
    assert.match(res.body.log[1].body, /^45\t2026-12-09 09:58:12/);
  });
});
