const config = require('./config');
const db = require('./db');
const { createApp } = require('./app');
const { startCutoffTimer } = require('./utils/fingerprint');

async function start(databaseUrl = config.databaseUrl) {
  await db.connect(databaseUrl);
  const server = createApp().listen(config.port, () => {
    console.log(`Kaksha API listening on http://localhost:${config.port}/api/v1`);
  });

  // Fingerprint attendance: mark absent at each class's cutoff time.
  startCutoffTimer();

  const shutdown = async () => {
    server.close();
    await db.disconnect();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start:', err.message);
    process.exit(1);
  });
}

module.exports = { start };
