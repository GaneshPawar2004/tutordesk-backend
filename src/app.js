const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const morgan = require('morgan');

const config = require('./config');
const db = require('./db');
const { requireAuth, requireAccess, requireOwner } = require('./middleware/auth');
const { notFoundHandler, errorHandler } = require('./middleware/error');

function createApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(helmet());
  app.use(cors({ origin: config.corsOrigins.length ? config.corsOrigins : false }));
  // Class imports carry a whole class's history (students × attendance days).
  app.use('/api/v1/classes/:classId/import', express.json({ limit: '10mb' }));
  app.use(express.json({ limit: '1mb' }));
  if (!config.isTest) app.use(morgan(config.isProd ? 'combined' : 'dev'));

  // Keep-alive for uptime pingers: never touches the database, so Neon can still sleep.
  app.get(['/health', '/api/ping'], (_req, res) => res.json({ ok: true }));
  // Render's health check runs every few seconds, so it must not touch the
  // database: a query here keeps Neon awake 24/7 and burns the free compute.
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  // Manual database check (open in a browser); not used by Render.
  app.get('/api/health/db', async (_req, res) => {
    await db.query('select 1');
    res.json({ ok: true, database: 'connected' });
  });

  // Fingerprint machines (eSSL/ZKTeco "Cloud Server" / ADMS mode).
  app.use('/iclock', require('./routes/iclock'));

  app.use('/', require('./routes/pages'));

  const api = express.Router();
  api.use('/auth', require('./routes/auth'));
  api.use('/admin', require('./routes/admin'));

  // Everything below needs a signed-in user.
  api.use(requireAuth);
  api.use('/account', require('./routes/account'));
  // ...and an institute whose trial/plan is running (see utils/access.js).
  api.use(requireAccess);
  api.use('/', require('./routes/overview'));
  api.use('/classes', require('./routes/classes'));
  api.use('/classes/:classId/attendance', require('./routes/attendance'));
  api.use('/classes/:classId/import', require('./routes/import'));
  api.use('/', require('./routes/students'));
  api.use('/', require('./routes/tests'));
  api.use('/', require('./routes/fees'));
  api.use('/', require('./routes/sms'));
  api.use('/me', require('./routes/me'));
  api.use('/users', requireOwner, require('./routes/users'));
  api.use('/devices', requireOwner, require('./routes/devices'));
  api.use('/staff-attendance', requireOwner, require('./routes/staffAttendance'));

  app.use('/api/v1', api);
  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
