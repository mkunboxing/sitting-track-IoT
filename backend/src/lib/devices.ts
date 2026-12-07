import { query, queryOne } from './db';
import { hashPassword, verifyPassword } from './auth';

/**
 * Device registry + ownership linking.
 *
 * The Arduino NEVER uses any of this — it keeps authenticating at the EMQX
 * broker and is identified by its device_id (MQTT topic segment), exactly as
 * before. This module is purely the user-side directory: which dashboard
 * account may see which device's sitting data.
 *
 * A devices row with user_id null is UNLINKED: its sessions (user_id null)
 * are visible in nobody's dashboard. The telemetry pipeline stamps new
 * sessions with the owner's user_id at open time (see getDeviceOwnerUserId +
 * sessionService.openSession).
 */

/** Same charset the firmware uses — must stay a safe MQTT topic segment. */
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function isValidDeviceId(deviceId: string): boolean {
  return DEVICE_ID_PATTERN.test(deviceId);
}

/** user_id of the account a device is linked to, or null (unlinked/unknown). */
export async function getDeviceOwnerUserId(deviceId: string): Promise<string | null> {
  try {
    const row = await queryOne<{ user_id: string | null }>(
      `SELECT user_id FROM devices WHERE device_id = $1 LIMIT 1`,
      [deviceId]
    );
    return row?.user_id ?? null;
  } catch (err: unknown) {
    console.error(`[DEVICES] Owner lookup failed for ${deviceId}:`, err instanceof Error ? err.message : err);
    return null;
  }
}

/** All device_ids linked to a user (empty when they have none). */
export async function getUserDeviceIds(userId: string): Promise<string[]> {
  try {
    const result = await query<{ device_id: string }>(
      `SELECT device_id FROM devices WHERE user_id = $1`,
      [userId]
    );
    return result.rows.map((row) => row.device_id);
  } catch (err: unknown) {
    console.error(`[DEVICES] Device list failed for user ${userId}:`, err instanceof Error ? err.message : err);
    return [];
  }
}

export interface TrackerDeviceRow {
  id: string;
  device_id: string;
  name: string;
  created_at: string;
}

export async function listDevicesForUser(userId: string): Promise<TrackerDeviceRow[]> {
  try {
    const result = await query<TrackerDeviceRow>(
      `SELECT id, device_id, name, created_at
       FROM devices
       WHERE user_id = $1
       ORDER BY created_at ASC`,
      [userId]
    );
    return result.rows;
  } catch (err: unknown) {
    console.error(`[DEVICES] Device list failed for user ${userId}:`, err instanceof Error ? err.message : err);
    return [];
  }
}

export type LinkDeviceResult =
  | { status: 'linked'; device: TrackerDeviceRow }
  | { status: 'already_linked'; device: TrackerDeviceRow }
  | { status: 'taken' }
  | { status: 'invalid_secret' }
  | { status: 'invalid_device_id' }
  | { status: 'db_error'; error: string };

/**
 * Link a device to a user ("Connect Device" flow).
 *
 * - Unknown device_id → registered and linked to this user (first claim wins).
 * - Already linked to this user → already_linked.
 * - Linked to ANOTHER user → taken (rejected; must be unlinked first).
 * - Unlinked → linked, but only when the stored device PIN (device_secret)
 *   is absent or matches the provided secret.
 *
 * On a successful link the device's currently-active sitting session (if any
 * was opened while the device was unlinked) is retroactively assigned to the
 * user so it appears on their dashboard immediately.
 */
export async function linkDevice(
  userId: string,
  deviceId: string,
  secret?: string,
  name?: string
): Promise<LinkDeviceResult> {
  if (!isValidDeviceId(deviceId)) return { status: 'invalid_device_id' };

  try {
    const existing = await queryOne<{
      id: string;
      device_id: string;
      user_id: string | null;
      name: string;
      device_secret: string | null;
      created_at: string;
    }>(
      `SELECT id, device_id, user_id, name, device_secret, created_at
       FROM devices
       WHERE device_id = $1
       LIMIT 1`,
      [deviceId]
    );

    const friendlyName = typeof name === 'string' && name.trim() ? name.trim().slice(0, 64) : null;

    if (existing) {
      if (existing.user_id === userId) {
        return {
          status: 'already_linked',
          device: { id: existing.id, device_id: existing.device_id, name: existing.name, created_at: existing.created_at },
        };
      }
      if (existing.user_id !== null) return { status: 'taken' };

      // Unlinked device: claim requires its PIN when one is stored
      if (existing.device_secret) {
        const ok =
          typeof secret === 'string' &&
          secret.length > 0 &&
          (await verifyPassword(secret, existing.device_secret));
        if (!ok) return { status: 'invalid_secret' };
      }

      const updated = await queryOne<TrackerDeviceRow>(
        `UPDATE devices
         SET user_id = $1,
             name = COALESCE($2, name)
         WHERE id = $3
         RETURNING id, device_id, name, created_at`,
        [userId, friendlyName, existing.id]
      );

      if (!updated) return { status: 'db_error', error: 'Failed to update device' };

      await backfillActiveSessionOwner(deviceId, userId);
      return { status: 'linked', device: updated };
    }

    // First claim of an unknown device_id — register + link. A secret provided
    // here is stored (hashed) so releasing and re-claiming later requires it.
    const hashedSecret =
      typeof secret === 'string' && secret.length > 0 ? await hashPassword(secret) : null;

    try {
      const created = await queryOne<TrackerDeviceRow>(
        `INSERT INTO devices (device_id, user_id, name, device_secret)
         VALUES ($1, $2, $3, $4)
         RETURNING id, device_id, name, created_at`,
        [deviceId, userId, friendlyName ?? 'Desk Sensor', hashedSecret]
      );
      if (!created) return { status: 'db_error', error: 'Failed to insert device' };
      await backfillActiveSessionOwner(deviceId, userId);
      return { status: 'linked', device: created };
    } catch (insertErr: unknown) {
      // Lost a claim race (unique index) — re-read and report honestly
      if ((insertErr as { code?: string })?.code === '23505') return { status: 'taken' };
      throw insertErr;
    }
  } catch (err: unknown) {
    return { status: 'db_error', error: err instanceof Error ? err.message : String(err) };
  }
}

export type UnlinkDeviceResult =
  | { status: 'unlinked' }
  | { status: 'not_owned' }
  | { status: 'db_error'; error: string };

/**
 * Release a device from the user's account (the row stays registered so a
 * stored PIN keeps protecting future claims). Only the owner can unlink.
 */
export async function unlinkDevice(userId: string, deviceId: string): Promise<UnlinkDeviceResult> {
  if (!isValidDeviceId(deviceId)) return { status: 'not_owned' };

  try {
    const result = await query<{ id: string }>(
      `UPDATE devices
       SET user_id = NULL
       WHERE device_id = $1 AND user_id = $2
       RETURNING id`,
      [deviceId, userId]
    );
    return result.rows.length > 0 ? { status: 'unlinked' } : { status: 'not_owned' };
  } catch (err: unknown) {
    return { status: 'db_error', error: err instanceof Error ? err.message : String(err) };
  }
}

/** Assign the device's still-open session (opened while unlinked) to its new owner. */
async function backfillActiveSessionOwner(deviceId: string, userId: string): Promise<void> {
  try {
    const result = await query<{ id: string }>(
      `UPDATE sitting_sessions
       SET user_id = $1
       WHERE device_id = $2
         AND ended_at IS NULL
         AND user_id IS NULL
       RETURNING id`,
      [userId, deviceId]
    );
    if (result.rows.length > 0) {
      console.log(`[DEVICES] ${deviceId}: assigned its active session to user ${userId}`);
    }
  } catch (err: unknown) {
    console.error(`[DEVICES] Active-session backfill failed for ${deviceId}:`, err instanceof Error ? err.message : err);
  }
}
