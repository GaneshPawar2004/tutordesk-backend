/**
 * Notifications: saved in `notifications` (the app's bell list) and pushed to
 * the user's phones with Firebase Cloud Messaging (HTTP v1 API).
 *
 * Push needs FIREBASE_SERVICE_ACCOUNT_FILE (the service-account JSON from the
 * Firebase console). Without it notifications are only saved.
 */
const fs = require('node:fs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const db = require('../db');

let account; // { project_id, client_email, private_key } | null
let access = { token: null, until: 0 };

function serviceAccount() {
  if (account !== undefined) return account;
  account = null;
  if (!config.firebaseServiceAccountFile) return account;
  try {
    account = JSON.parse(fs.readFileSync(config.firebaseServiceAccountFile, 'utf8'));
  } catch (e) {
    console.error('[push] cannot read the Firebase service account:', e.message);
  }
  return account;
}

async function accessToken(a) {
  if (access.token && Date.now() < access.until) return access.token;
  const now = Math.floor(Date.now() / 1000);
  const assertion = jwt.sign(
    {
      iss: a.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    a.private_key,
    { algorithm: 'RS256' },
  );
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }),
  });
  if (!res.ok) throw new Error(`token ${res.status}`);
  const j = await res.json();
  access = { token: j.access_token, until: Date.now() + (j.expires_in - 300) * 1000 };
  return access.token;
}

/** Sends one push; returns false if the token is no longer valid. */
async function fcmSend(token, { title, body, kind }) {
  const a = serviceAccount();
  if (!a) return true;
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${a.project_id}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken(a)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token,
        notification: { title, body },
        data: { kind },
        android: { priority: 'high' },
      },
    }),
  });
  if (res.ok) return true;
  const text = await res.text();
  if (res.status === 404 || /UNREGISTERED|INVALID_ARGUMENT/.test(text)) return false;
  throw new Error(`fcm ${res.status} ${text.slice(0, 200)}`);
}

let sender = fcmSend;
/** Tests replace the Firebase call. */
const setSender = (fn) => {
  sender = fn || fcmSend;
};

/** Saves the notification for each user and pushes it to their phones. */
async function notify(userIds, { kind, title, body }) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  await db.query(
    `insert into notifications (user_id, kind, title, body) select unnest($1::uuid[]), $2, $3, $4`,
    [ids, kind, title, body],
  );
  const tokens = await db.query('select token from push_tokens where user_id = any($1::uuid[])', [ids]);
  for (const { token } of tokens) {
    try {
      if (!(await sender(token, { title, body, kind }))) {
        await db.query('delete from push_tokens where token = $1', [token]);
      }
    } catch (e) {
      console.error('[push]', e.message);
    }
  }
}

module.exports = { notify, setSender };
