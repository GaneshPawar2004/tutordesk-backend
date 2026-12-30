const express = require('express');

const db = require('../db');
const fp = require('../utils/fingerprint');

/**
 * Fingerprint machines (eSSL / ZKTeco) in "Cloud Server → ADMS" mode talk to
 * /iclock/* (some firmware adds ".aspx"). Every request is noted in
 * device_log (newest MAX_ROWS) to help with setup. Punches of a machine the
 * owner linked in the app (devices table) mark attendance; unlinked machines
 * are only logged.
 *
 * Protocol (ZKTeco PUSH / ADMS):
 *  GET  /iclock/cdata?SN=…&options=all  handshake → server sends its options
 *  POST /iclock/cdata?SN=…&table=ATTLOG punches, one per line:
 *       PIN \t YYYY-MM-DD HH:MM:SS \t status \t verify …  → "OK: <count>"
 *  POST /iclock/cdata?SN=…&table=OPERLOG user changes ("USER PIN=…"), fingerprints
 *  GET  /iclock/getrequest?SN=…&INFO=…  asks for commands → "C:<id>:<command>" lines or "OK"
 *  POST /iclock/devicecmd?SN=…          command results: "ID=<id>&Return=<code>&CMD=…" lines
 */
const router = express.Router();

router.use(express.text({ type: () => true, limit: '2mb' }));

/**
 * Machines set their clock from our HTTP "Date" header (UTC) plus the
 * TimeZone option — and this firmware reads TimeZone in whole hours only
 * ("5.5" → 5), which left them exactly 30 minutes slow. So we say TimeZone=5
 * and send a Date 30 minutes ahead: 5 h + 30 min = India time.
 */
const TZ_HOURS = 5;
const TZ_EXTRA_MS = 30 * 60 * 1000;
router.use((_req, res, next) => {
  res.setHeader('Date', new Date(Date.now() + TZ_EXTRA_MS).toUTCString());
  next();
});

const MAX_BODY = 20000; // keep the log small
const MAX_ROWS = 2000;
const COMMANDS_PER_POLL = 20;
const RESEND_MINUTES = 5; // a command sent without a result is sent again after this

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

/** The linked machine (devices row) with serial [sn], noting that it is online; null if not linked. */
async function seen(sn, info) {
  if (!sn) return null;
  // INFO = "firmware,users,fingerprints,records,ip,…"
  const parts = typeof info === 'string' ? info.split(',') : [];
  const num = (v) => (/^\d+$/.test(v || '') ? Number(v) : null);
  return db.one(
    `update devices set last_seen_at = now(),
       users_count = coalesce($2, users_count), fingers_count = coalesce($3, fingers_count)
     where sn = $1 returning *`,
    [sn.toUpperCase(), num(parts[1]), num(parts[2])],
  );
}

/** A queued command as this machine's firmware expects it. */
function render(cmd, style) {
  if (cmd.kind === 'query_users') return 'DATA QUERY USERINFO';
  // Delete a user (and its fingerprints). name = 'alt' after the first form failed.
  if (cmd.kind === 'delete') {
    return (style === 'v3') !== (cmd.name === 'alt')
      ? `DATA DELETE USERINFO PIN=${cmd.pin}`
      : `DATA DEL_USER PIN=${cmd.pin}`;
  }
  // Names: no tabs/newlines; the machine shows at most ~24 characters.
  const name = cmd.name.replace(/[\t\r\n]/g, ' ').slice(0, 24);
  return style === 'v3'
    ? `DATA UPDATE USERINFO PIN=${cmd.pin}\tName=${name}\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=0000000100000000\tVerify=0`
    : `DATA USER PIN=${cmd.pin}\tName=${name}\tPri=0\tPasswd=\tCard=\tGrp=1\tTZ=`;
}

const text = (res, s) => res.type('text/plain').send(s);

router.get(['/cdata', '/cdata.aspx'], async (req, res) => {
  const { sn } = await logRequest(req);
  await seen(sn);
  // Handshake: the machine's settings for talking to us. Punches (AttLog),
  // new/changed users (EnrollUser, ChgUser: IDs and names, so we know which
  // IDs are taken) and the operation log (OpLog: "fingerprint enrolled for
  // ID x" events) — not EnrollFP, which would upload fingerprint templates.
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
      'TransFlag=TransData AttLog OpLog EnrollUser ChgUser',
      `TimeZone=${TZ_HOURS}`,
      'Realtime=1',
      'Encrypt=None',
    ].join('\n'),
  );
});

router.post(['/cdata', '/cdata.aspx'], async (req, res) => {
  const { sn, body } = await logRequest(req);
  const lines = body.split('\n').filter((l) => l.trim()).length;
  const device = await seen(sn);
  const table = String(req.query.table || '').toUpperCase();
  if (device) {
    try {
      if (table === 'ATTLOG') await fp.recordPunches(device, fp.parseAttlog(body));
      else {
        await fp.rememberPins(device.sn, fp.parseUserPins(body));
        await fp.rememberFingers(device.sn, fp.parseFingerPins(body));
      }
    } catch (e) {
      console.error('[iclock] cdata failed', e.message);
      // No "OK": the machine keeps the data and sends it again later.
      return res.status(500).type('text/plain').send('ERROR');
    }
  }
  text(res, `OK: ${lines}`);
});

router.get(['/getrequest', '/getrequest.aspx'], async (req, res) => {
  const { sn } = await logRequest(req);
  const device = await seen(sn, req.query.INFO);
  if (!device) return text(res, 'OK');
  const cmds = await db.query(
    `update device_commands set status = 'sent', sent_at = now()
     where id in (
       select id from device_commands
       where sn = $1 and (status = 'pending' or (status = 'sent' and sent_at < now() - interval '${RESEND_MINUTES} minutes'))
       order by id limit ${COMMANDS_PER_POLL}
     ) returning *`,
    [device.sn],
  );
  if (!cmds.length) return text(res, 'OK');
  cmds.sort((a, b) => Number(a.id) - Number(b.id));
  text(res, cmds.map((c) => `C:${c.id}:${render(c, device.cmd_style)}`).join('\n') + '\n');
});

router.post(['/devicecmd', '/devicecmd.aspx'], async (req, res) => {
  const { sn, body } = await logRequest(req);
  const device = await seen(sn);
  if (device) {
    let switchStyle = false;
    for (const line of body.split('\n')) {
      const p = new URLSearchParams(line.trim());
      const id = p.get('ID');
      const ret = Number(p.get('Return'));
      if (!/^\d+$/.test(id || '') || Number.isNaN(ret)) continue;
      const cmd = await db.one(
        `update device_commands set status = $3, result = $4, done_at = now()
         where id = $1 and sn = $2 returning *`,
        [id, device.sn, ret >= 0 ? 'done' : 'failed', `Return=${ret}`],
      );
      if (cmd && ret < 0 && cmd.kind === 'user' && device.cmd_style === 'v2') switchStyle = true;
      if (cmd && cmd.kind === 'delete') {
        if (ret >= 0) {
          await db.query('delete from device_users where sn = $1 and pin = $2', [device.sn, cmd.pin]);
        } else if (cmd.name !== 'alt') {
          // Try the other command form once.
          await db.query(
            "update device_commands set status = 'pending', sent_at = null, name = 'alt' where id = $1",
            [cmd.id],
          );
        }
      }
      // The machine has uploaded all its users (sent before this result).
      if (cmd && ret >= 0 && cmd.kind === 'query_users') {
        await db.query('update devices set users_reported_at = now() where sn = $1', [device.sn]);
        // Forget IDs deleted on the machine; take "has a finger" from the list.
        if (cmd.sent_at) await fp.reconcileUsers(device.sn, cmd.sent_at);
      }
    }
    if (switchStyle) {
      // This firmware does not know "DATA USER": use the newer command and try again.
      await db.query("update devices set cmd_style = 'v3' where sn = $1", [device.sn]);
      await db.query(
        "update device_commands set status = 'pending', sent_at = null where sn = $1 and kind = 'user' and status = 'failed'",
        [device.sn],
      );
    }
  }
  text(res, 'OK');
});

// Anything else the machine asks for (e.g. /iclock/ping): note it, say OK.
router.all('/{*rest}', async (req, res) => {
  await logRequest(req);
  text(res, 'OK');
});

module.exports = router;
