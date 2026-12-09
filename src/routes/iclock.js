const express = require('express');

const db = require('../db');

/**
 * Fingerprint machines (eSSL / ZKTeco) in "Cloud Server → ADMS" mode talk to
 * /iclock/* (some firmware adds ".aspx"). TEST STAGE: every request is only
 * written to device_log (no attendance is changed) so we can see what the
 * machine sends.
 *
 * Protocol (ZKTeco PUSH / ADMS):
 *  GET  /iclock/cdata?SN=…&options=all  handshake → server sends its options
 *  POST /iclock/cdata?SN=…&table=ATTLOG punches, one per line:
 *       PIN \t YYYY-MM-DD HH:MM:SS \t status \t verify …  → "OK: <count>"
 *  GET  /iclock/getrequest?SN=…         asks for commands → "OK" (none)
 *  POST /iclock/devicecmd?SN=…          command results    → "OK"
 */
const router = express.Router();

router.use(express.text({ type: () => true, limit: '2mb' }));

const MAX_BODY = 20000; // keep the log small
const MAX_ROWS = 2000;

// Fingerprint/face templates are biometric data: never stored, only noted.
const TEMPLATE = /\bTMP=[^\t\r\n]*/g;

async function logRequest(req) {
  const sn = String(req.query.SN || req.query.sn || '').slice(0, 64);
  const raw = typeof req.body === 'string' ? req.body : '';
  const body = raw.replace(TEMPLATE, 'TMP=[removed]');
  try {
    await db.query(
      `insert into device_log (sn, method, path, query, body, ip)
       values ($1, $2, $3, $4, $5, $6)`,
      [sn, req.method, req.path.slice(0, 100), JSON.stringify(req.query).slice(0, 2000), body.slice(0, MAX_BODY), req.ip || ''],
    );
    // Keep only the newest rows.
    await db.query(
      `delete from device_log where id in (
         select id from device_log order by id desc offset $1)`,
      [MAX_ROWS],
    );
  } catch (e) {
    console.error('device_log insert failed', e.message);
  }
  const lines = body ? body.split('\n').filter(Boolean).length : 0;
  console.log(`[iclock] ${req.method} ${req.path} SN=${sn} lines=${lines}`);
  return { sn, body };
}

const text = (res, s) => res.type('text/plain').send(s);

router.get(['/cdata', '/cdata.aspx'], async (req, res) => {
  const { sn } = await logRequest(req);
  // Handshake: the machine's settings for talking to us. Only punches
  // (AttLog) — no user/fingerprint uploads (OpLog).
  text(
    res,
    [
      `GET OPTION FROM: ${sn}`,
      'ATTLOGStamp=None',
      'OPERLOGStamp=9999',
      'ATTPHOTOStamp=None',
      'ErrorDelay=60',
      'Delay=30',
      'TransTimes=00:00;14:05',
      'TransInterval=1',
      'TransFlag=TransData AttLog',
      'TimeZone=5.5',
      'Realtime=1',
      'Encrypt=None',
    ].join('\n'),
  );
});

router.post(['/cdata', '/cdata.aspx'], async (req, res) => {
  const { body } = await logRequest(req);
  const lines = body.split('\n').filter((l) => l.trim()).length;
  text(res, `OK: ${lines}`);
});

router.get(['/getrequest', '/getrequest.aspx'], async (req, res) => {
  await logRequest(req);
  text(res, 'OK');
});

router.post(['/devicecmd', '/devicecmd.aspx'], async (req, res) => {
  await logRequest(req);
  text(res, 'OK');
});

// Anything else the machine asks for (e.g. /iclock/ping): note it, say OK.
router.all('/{*rest}', async (req, res) => {
  await logRequest(req);
  text(res, 'OK');
});

module.exports = router;
