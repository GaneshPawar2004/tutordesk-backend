/*
 * One-time Neon -> RDS PostgreSQL copy.
 *
 * Safety gates:
 *   MIGRATION_CONFIRM=copy-neon-to-rds
 *   SOURCE_WRITES_STOPPED=yes
 *   MIGRATION_TARGET_URL=<empty RDS database URL>
 *
 * The source URL comes from MIGRATION_SOURCE_URL, NEON_DB_URL, or DATABASE_URL.
 * The script creates the app schema on RDS, refuses a non-empty target, copies
 * all known tables in foreign-key order, preserves IDs and bytes, then verifies
 * row counts. It never changes or deletes source data.
 */
require('dotenv').config({ quiet: true });

const fs = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');

const TABLES = [
  { name: 'institutes', key: ['id'], defer: ['owner_id'] },
  { name: 'users', key: ['id'] },
  { name: 'otps', key: ['email', 'purpose'] },
  { name: 'classes', key: ['id'] },
  { name: 'students', key: ['id'] },
  { name: 'attendance', key: ['id'] },
  { name: 'tests', key: ['id'] },
  { name: 'fee_payments', key: ['id'] },
  { name: 'attendance_records', key: ['attendance_id', 'student_id'] },
  { name: 'test_marks', key: ['test_id', 'student_id'] },
  { name: 'student_photos', key: ['student_id'] },
  { name: 'sms_batches', key: ['id'] },
  { name: 'sms_messages', key: ['id'] },
  { name: 'attendance_changes', key: ['id'] },
  { name: 'institute_logos', key: ['institute_id'] },
  { name: 'device_log', key: ['id'] },
];

const BATCH_SIZE = 500;
const quote = (identifier) => `"${identifier.replaceAll('"', '""')}"`;

function connectionHost(value) {
  try {
    return new URL(value).host;
  } catch {
    return '(unparseable URL)';
  }
}

async function tableNames(client) {
  const result = await client.query(
    `select tablename from pg_tables where schemaname = 'public'`,
  );
  return new Set(result.rows.map((row) => row.tablename));
}

async function countRows(client, table) {
  const result = await client.query(
    `select count(*)::bigint as count from public.${quote(table)}`,
  );
  return Number(result.rows[0].count);
}

async function copyTable(source, target, spec, hasTable) {
  if (!hasTable) {
    console.log(`  ${spec.name}: not present in source; target remains empty`);
    return 0;
  }

  let lastKey = null;
  let copied = 0;
  const columns = new Set();

  while (true) {
    const keySql = spec.key.map(quote).join(', ');
    const params = [];
    let where = '';
    if (lastKey) {
      const placeholders = lastKey.map((value) => {
        params.push(value);
        return `$${params.length}`;
      });
      where = `where (${keySql}) > (${placeholders.join(', ')})`;
    }
    params.push(BATCH_SIZE);
    const batch = await source.query(
      `select * from public.${quote(spec.name)} ${where}
       order by ${keySql} limit $${params.length}`,
      params,
    );
    if (batch.rows.length === 0) break;

    for (const row of batch.rows) {
      const names = Object.keys(row);
      names.forEach((name) => columns.add(name));
      const values = names.map((name) =>
        spec.defer?.includes(name) ? null : row[name],
      );
      const marks = names.map((_, index) => `$${index + 1}`);
      await target.query(
        `insert into public.${quote(spec.name)} (${names.map(quote).join(', ')})
         values (${marks.join(', ')})`,
        values,
      );
      copied += 1;
    }
    lastKey = spec.key.map((key) => batch.rows.at(-1)[key]);
  }

  console.log(`  ${spec.name}: copied ${copied} row(s)`);
  return copied;
}

async function main() {
  if (process.env.MIGRATION_CONFIRM !== 'copy-neon-to-rds') {
    throw new Error('Set MIGRATION_CONFIRM=copy-neon-to-rds to start the copy.');
  }
  if (process.env.SOURCE_WRITES_STOPPED !== 'yes') {
    throw new Error(
      'Stop backend writes during the final copy, then set SOURCE_WRITES_STOPPED=yes.',
    );
  }

  const sourceUrl =
    process.env.MIGRATION_SOURCE_URL ||
    process.env.NEON_DB_URL ||
    process.env.DATABASE_URL;
  const targetUrl = process.env.MIGRATION_TARGET_URL;
  if (!sourceUrl || !targetUrl) {
    throw new Error(
      'Set the Neon source URL and MIGRATION_TARGET_URL. Connection strings are never logged.',
    );
  }
  if (connectionHost(sourceUrl) === connectionHost(targetUrl)) {
    throw new Error('Source and target point to the same host; refusing to proceed.');
  }

  const source = new Client({ connectionString: sourceUrl });
  const target = new Client({ connectionString: targetUrl });
  let sourceTransaction = false;
  let targetTransaction = false;
  try {
    await source.connect();
    await target.connect();
    console.log(
      `Connected to source ${connectionHost(sourceUrl)} and target ${connectionHost(targetUrl)}.`,
    );

    const known = new Set(TABLES.map((table) => table.name));
    const existingTables = await tableNames(target);
    const unknownTargetTables = [...existingTables].filter((name) => !known.has(name));
    if (unknownTargetTables.length) {
      throw new Error(
        `Unexpected target tables require review before migration: ${unknownTargetTables.join(', ')}`,
      );
    }

    if (existingTables.size) {
      const missingTables = [...known].filter((name) => !existingTables.has(name));
      if (missingTables.length) {
        throw new Error(
          `The target has an incomplete app schema; missing tables: ${missingTables.join(', ')}`,
        );
      }
      for (const table of existingTables) {
        if ((await countRows(target, table)) !== 0) {
          throw new Error(
            `The target table ${table} is not empty. Use a fresh, empty RDS database.`,
          );
        }
      }
      console.log('Target app schema exists and is empty; reusing it.');
    } else {
      const schema = fs.readFileSync(path.join(__dirname, '../src/schema.sql'), 'utf8');
      await target.query(schema);
      console.log('Created the app schema on the empty target.');
    }

    await source.query('begin isolation level repeatable read read only');
    sourceTransaction = true;
    await target.query('begin');
    targetTransaction = true;

    const sourceTables = await tableNames(source);
    const unknown = [...sourceTables].filter((name) => !known.has(name));
    if (unknown.length) {
      throw new Error(
        `Unexpected source tables require review before migration: ${unknown.join(', ')}`,
      );
    }

    const expected = new Map();
    for (const spec of TABLES) {
      if (sourceTables.has(spec.name)) {
        expected.set(spec.name, await countRows(source, spec.name));
      }
      await copyTable(source, target, spec, sourceTables.has(spec.name));
    }

    const institutes = sourceTables.has('institutes')
      ? await source.query('select id, owner_id from public.institutes where owner_id is not null')
      : { rows: [] };
    if (institutes.rows.length) {
      await target.query('alter table public.institutes disable trigger institutes_touch');
      for (const row of institutes.rows) {
        await target.query(
          'update public.institutes set owner_id = $2 where id = $1',
          [row.id, row.owner_id],
        );
      }
      await target.query('alter table public.institutes enable trigger institutes_touch');
    }

    if (sourceTables.has('device_log')) {
      await target.query(
        `select setval(
          pg_get_serial_sequence('public.device_log', 'id'),
          coalesce((select max(id) from public.device_log), 1),
          exists(select 1 from public.device_log)
        )`,
      );
    }

    for (const spec of TABLES) {
      const targetCount = await countRows(target, spec.name);
      const sourceCount = expected.get(spec.name) || 0;
      if (targetCount !== sourceCount) {
        throw new Error(
          `Row-count verification failed for ${spec.name}: source=${sourceCount}, target=${targetCount}`,
        );
      }
    }

    await target.query('commit');
    targetTransaction = false;
    await source.query('commit');
    sourceTransaction = false;
    console.log('Migration copied and verified. Source database remains unchanged.');
  } catch (error) {
    if (targetTransaction) await target.query('rollback').catch(() => {});
    if (sourceTransaction) await source.query('rollback').catch(() => {});
    throw error;
  } finally {
    await Promise.all([source.end(), target.end()]);
  }
}

main().catch((error) => {
  console.error(`Migration stopped: ${error.message}`);
  process.exitCode = 1;
});
