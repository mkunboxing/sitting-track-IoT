/**
 * One-time data migration: user accounts + device linking.
 * Run from backend/ AFTER the SQL migration
 * (supabase/migrations/20261004000000_auth_users_devices.sql) has been applied:
 *
 *   npx tsx --env-file=.env scripts/migrate-auth.ts
 *
 * What it does (idempotent — safe to run again):
 *   1. Creates the default test/admin account (ADMIN_USERNAME / ADMIN_PASSWORD,
 *      default admin / admin123 — bcrypt-hashed like every password; the
 *      plaintext is never stored). Existing accounts are left untouched.
 *   2. Assigns ALL existing sitting sessions (user_id is null) to the admin
 *      account and tags them with the device id — nothing is deleted, and the
 *      admin dashboard keeps showing the full history exactly as before.
 *   3. Registers + links the Arduino (DEVICE_ID, default sitting-tracker-01 —
 *      same id the firmware publishes to MQTT with) to the admin account, so
 *      its new sessions keep flowing to the admin dashboard.
 */
import 'dotenv/config';
import bcrypt from 'bcryptjs';
import { getPool, isDatabaseConfigured, query, queryOne } from '../src/lib/db.js';

const ADMIN_USERNAME = (process.env.ADMIN_USERNAME || 'admin').trim();
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const DEVICE_ID = (process.env.DEVICE_ID || 'sitting-tracker-01').trim();

async function main(): Promise<void> {
  if (!isDatabaseConfigured()) {
    console.error('✗ Database is not configured — set DATABASE_URL in backend/.env');
    process.exit(1);
  }

  // 0. Make sure the SQL migration ran (users table must exist)
  try {
    await query('SELECT id FROM users LIMIT 1');
  } catch (probeErr: unknown) {
    console.error('✗ The "users" table is missing. Apply the SQL migration FIRST:');
    console.error('    supabase/schema.sql');
    console.error(`  (Database said: ${probeErr instanceof Error ? probeErr.message : probeErr})`);
    process.exit(1);
  }

  // 1. Default test/admin account (never overwrite an existing one)
  console.log(`\n[1/3] Admin account (${ADMIN_USERNAME})`);
  const existingAdmin = await queryOne<{ id: string; username: string }>(
    `SELECT id, username FROM users WHERE lower(username) = lower($1) LIMIT 1`,
    [ADMIN_USERNAME]
  );

  let adminId: string;
  if (existingAdmin) {
    adminId = existingAdmin.id;
    console.log(`  = already exists (${existingAdmin.id}) — left untouched`);
  } else {
    const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    const created = await queryOne<{ id: string; username: string }>(
      `INSERT INTO users (username, password_hash)
       VALUES ($1, $2)
       RETURNING id, username`,
      [ADMIN_USERNAME, passwordHash]
    );
    if (!created) {
      console.error('  ✗ Failed to create admin account');
      process.exit(1);
    }
    adminId = created.id;
    console.log(`  ✓ created (${created.id})`);
    if (!process.env.ADMIN_PASSWORD) {
      console.log('  ⚠ default password "admin123" used — set ADMIN_PASSWORD in backend/.env to choose your own.');
    }
  }

  // 2. Assign every existing sitting session to the admin account
  console.log('\n[2/3] Existing sitting sessions');
  const assigned = await query<{ id: string }>(
    `UPDATE sitting_sessions
     SET user_id = $1, device_id = $2
     WHERE user_id IS NULL
     RETURNING id`,
    [adminId, DEVICE_ID]
  );
  console.log(`  ✓ ${assigned.rows.length} existing session(s) assigned to ${ADMIN_USERNAME} (user_id was null) — nothing deleted`);

  // 3. Register + link the Arduino to the admin account
  console.log(`\n[3/3] Device linking (${DEVICE_ID})`);
  const device = await queryOne<{ id: string; device_id: string; user_id: string | null }>(
    `SELECT id, device_id, user_id FROM devices WHERE device_id = $1 LIMIT 1`,
    [DEVICE_ID]
  );

  if (!device) {
    await query(
      `INSERT INTO devices (device_id, user_id, name)
       VALUES ($1, $2, 'Desk Sensor')`,
      [DEVICE_ID, adminId]
    );
    console.log(`  ✓ registered and linked to ${ADMIN_USERNAME}`);
  } else if (device.user_id === adminId) {
    console.log('  = already linked to the admin account');
  } else if (device.user_id === null) {
    await query(
      `UPDATE devices SET user_id = $1 WHERE id = $2`,
      [adminId, device.id]
    );
    console.log(`  ✓ linked to ${ADMIN_USERNAME}`);
  } else {
    console.log(`  ⚠ already linked to another user (${device.user_id}) — left untouched`);
  }

  await getPool().end();
  console.log('\nDone. Log in on the dashboard with the admin account; new users can sign up and link their own devices.');
}

main().catch((err: unknown) => {
  console.error('✗ Migration failed:', err);
  process.exit(1);
});
