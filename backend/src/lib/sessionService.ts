import { isDatabaseConfigured, query, queryOne } from './db';
import { eventBroadcaster } from './eventBroadcaster';
import type { PostureState, SittingSession } from '../types/sitting';

/**
 * Session lifecycle service — the single source of truth for opening and
 * closing sitting sessions. Shared by the MQTT telemetry subscriber
 * (lib/mqttClient.ts → lib/telemetryProcessor.ts), the away grace period
 * (lib/sessionGrace.ts) and the dashboard controls on /simulate so every
 * caller behaves identically.
 *
 * Atomicity: the database's partial unique index
 * (idx_sitting_sessions_one_active, WHERE ended_at IS NULL) guarantees at
 * most one active session; the 23505 race handler below resolves the loser.
 *
 * Posture: while a session is active it is always in exactly one posture
 * stretch ('relaxing' or 'attentive'). The running stretch lives in
 * posture_state + posture_changed_at; whenever the posture changes (or the
 * session closes) the completed stretch is flushed into the relax_seconds /
 * attentive_seconds columns so no time is lost.
 */

export type OpenSessionResult =
  | { status: 'started'; session: SittingSession }
  | { status: 'already_active'; session: SittingSession | null; reason: 'pre_existing' | 'race' }
  | { status: 'db_error'; error: string };

export type CloseSessionResult =
  | { status: 'stopped'; session: SittingSession; durationSeconds: number }
  | { status: 'no_active_session' }
  | { status: 'db_error'; error: string };

export type SetPostureResult =
  | { status: 'updated'; session: SittingSession }
  | { status: 'unchanged'; session: SittingSession | null }
  | { status: 'db_error'; error: string };

/**
 * Who a newly opened session belongs to. The telemetry pipeline passes the
 * device's owner (resolved from the devices table — lib/devices.ts); the
 * dashboard simulate controls pass the logged-in user. null/omitted = the
 * session is created unowned (user_id null → invisible in every dashboard,
 * e.g. telemetry from a device nobody has linked).
 */
export interface SessionOwner {
  userId?: string | null;
  deviceId?: string | null;
}

export const canUseDatabase = (): boolean => isDatabaseConfigured();

/** Minimal shape of a sitting_sessions row needed for posture math */
export interface PostureSessionRow {
  started_at: string;
  posture_state: string | null;
  posture_changed_at: string | null;
  relax_seconds: number | null;
  attentive_seconds: number | null;
}

/**
 * Accumulate the running posture stretch of an active session up to `until`
 * into the completed-second columns. Legacy rows (null posture fields) fall
 * back to started_at and contribute nothing.
 */
export function accumulatePosture(session: PostureSessionRow, until: Date): {
  relaxSeconds: number;
  attentiveSeconds: number;
} {
  const sinceMs = new Date(session.posture_changed_at ?? session.started_at).getTime();
  const stretchSeconds = Math.max(0, Math.floor((until.getTime() - sinceMs) / 1000));

  const relaxSeconds = (session.relax_seconds ?? 0) +
    (session.posture_state === 'relaxing' ? stretchSeconds : 0);
  const attentiveSeconds = (session.attentive_seconds ?? 0) +
    (session.posture_state === 'attentive' ? stretchSeconds : 0);

  return { relaxSeconds, attentiveSeconds };
}

/** Live stretch of the active session's current posture, in seconds */
export function currentPostureStretchSeconds(session: PostureSessionRow, now: Date): number {
  if (session.posture_state === null) return 0;
  const sinceMs = new Date(session.posture_changed_at ?? session.started_at).getTime();
  return Math.max(0, Math.floor((now.getTime() - sinceMs) / 1000));
}

/**
 * Open a sitting session if one does not already exist, starting it in the
 * given posture. Mirrors the previous POST /api/sitting/start logic exactly.
 *
 * `startedAt` overrides the server "now" for started_at/posture_changed_at —
 * the device's confirmed-state first-detection moment, so the firmware's
 * sitting-confirmation window doesn't inflate the recorded duration. Callers
 * without a device-derived moment (dashboard simulate controls) omit it.
 */
export async function openSession(
  posture: PostureState = 'attentive',
  startedAt?: Date,
  owner?: SessionOwner
): Promise<OpenSessionResult> {
  try {
    // 1. Check for existing active session (ended_at IS NULL)
    const existingActive = await queryOne<SittingSession>(
      `SELECT * FROM sitting_sessions
       WHERE ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`
    );

    // 2. Edge Case Handling: Duplicate START or device restarted while sitting
    if (existingActive) {
      return { status: 'already_active', session: existingActive, reason: 'pre_existing' };
    }

    // 3. Create new session (server clock unless a device-derived start is given;
    //    the posture stretch begins with the session so no time goes unclassified).
    //    Ownership (user_id/device_id) is stamped at open time from the device's
    //    linked account — null stays invisible in every dashboard.
    const startIso = (startedAt ?? new Date()).toISOString();
    let newSession: SittingSession | null = null;
    try {
      newSession = await queryOne<SittingSession>(
        `INSERT INTO sitting_sessions (
           started_at, ended_at, duration_seconds, posture_state,
           posture_changed_at, relax_seconds, attentive_seconds, user_id, device_id
         )
         VALUES ($1, NULL, NULL, $2, $3, 0, 0, $4, $5)
         RETURNING *`,
        [startIso, posture, startIso, owner?.userId ?? null, owner?.deviceId ?? null]
      );
    } catch (insertErr: unknown) {
      // If a race condition triggered the unique index constraint (23505)
      if ((insertErr as { code?: string })?.code === '23505') {
        const fallbackActive = await queryOne<SittingSession>(
          `SELECT * FROM sitting_sessions
           WHERE ended_at IS NULL
           ORDER BY started_at DESC
           LIMIT 1`
        );
        return { status: 'already_active', session: fallbackActive, reason: 'race' };
      }
      return {
        status: 'db_error',
        error: insertErr instanceof Error ? insertErr.message : String(insertErr),
      };
    }

    if (!newSession) {
      return { status: 'db_error', error: 'Failed to insert sitting session' };
    }

    // Broadcast change immediately to the owner's open dashboard tabs (< 20ms)
    eventBroadcaster.broadcast('start', { session: newSession }, { userId: newSession.user_id ?? null });

    return { status: 'started', session: newSession };
  } catch (err: unknown) {
    console.error('[SESSION] Unexpected error opening session:', err);
    return { status: 'db_error', error: err instanceof Error ? err.message : 'Internal server error' };
  }
}

/**
 * Transition the active session to a new posture, flushing the completed
 * stretch into the per-posture columns. Opens a session when the device
 * reports a posture while vacant (e.g. straight into relaxing) — `startedAt`
 * backdates that open to the device's first-detection moment (see openSession).
 */
export async function setPosture(
  posture: PostureState,
  startedAt?: Date,
  owner?: SessionOwner
): Promise<SetPostureResult> {
  try {
    const activeSession = await queryOne<SittingSession>(
      `SELECT * FROM sitting_sessions
       WHERE ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`
    );

    // Posture reported while vacant — start tracking in that posture
    if (!activeSession) {
      const opened = await openSession(posture, startedAt, owner);
      if (opened.status === 'db_error') return opened;
      if (opened.status === 'started') return { status: 'updated', session: opened.session };
      return { status: 'unchanged', session: opened.session };
    }

    // Same posture as the running stretch — nothing to do
    if (activeSession.posture_state === posture) {
      return { status: 'unchanged', session: activeSession };
    }

    // Flush the completed stretch, then switch the running stretch pointer
    const now = new Date();
    const { relaxSeconds, attentiveSeconds } = accumulatePosture(activeSession, now);
    const nowIso = now.toISOString();

    const updatedSession = await queryOne<SittingSession>(
      `UPDATE sitting_sessions
       SET posture_state = $1,
           posture_changed_at = $2,
           relax_seconds = $3,
           attentive_seconds = $4
       WHERE id = $5
       RETURNING *`,
      [posture, nowIso, relaxSeconds, attentiveSeconds, activeSession.id]
    );

    if (!updatedSession) {
      return { status: 'db_error', error: 'Failed to update posture' };
    }

    // Lightweight push to the owner's dashboard tabs — carries the new posture
    // and the updated totals so clients can refresh without waiting for a poll.
    eventBroadcaster.broadcastEvent('POSTURE_CHANGE', {
      sessionId: updatedSession.id,
      state: posture,
      relaxSeconds,
      attentiveSeconds,
      postureChangedAt: nowIso,
    }, { userId: updatedSession.user_id ?? null });

    return { status: 'updated', session: updatedSession };
  } catch (err: unknown) {
    console.error('[SESSION] Unexpected error setting posture:', err);
    return { status: 'db_error', error: err instanceof Error ? err.message : 'Internal server error' };
  }
}

/**
 * Close the active sitting session. Mirrors the previous POST /api/sitting/stop
 * logic, with optional device-derived timing: `endedAt` backdates the close to
 * the vacancy first-detection moment so the firmware's vacancy-confirmation
 * window doesn't inflate the recorded duration. It is clamped to
 * [started_at, now] so a bogus device value can never produce a negative or
 * future-ended session. The running posture stretch is flushed up to the
 * (possibly backdated) end so confirmation-window time never counts as
 * relax/attentive either.
 */
export async function closeActiveSession(endedAt?: Date): Promise<CloseSessionResult> {
  try {
    // 1. Find the currently active session (ended_at IS NULL)
    const activeSession = await queryOne<SittingSession>(
      `SELECT * FROM sitting_sessions
       WHERE ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`
    );

    // 2. Edge Case Handling: Duplicate STOP or STOP without an active session
    if (!activeSession) {
      return { status: 'no_active_session' };
    }

    // 3. Server is the source of truth for the clock; the device-derived end
    //    moment only shifts the timestamp back within [started_at, now].
    const startMs = new Date(activeSession.started_at).getTime();
    const stopMs = Math.min(Math.max(endedAt?.getTime() ?? Date.now(), startMs), Date.now());
    const stopTime = new Date(stopMs);
    const durationSeconds = Math.max(0, Math.floor((stopMs - startMs) / 1000));

    // Flush the running posture stretch up to the stop time
    const { relaxSeconds, attentiveSeconds } = accumulatePosture(activeSession, stopTime);

    const updatedSession = await queryOne<SittingSession>(
      `UPDATE sitting_sessions
       SET ended_at = $1,
           duration_seconds = $2,
           posture_state = NULL,
           posture_changed_at = NULL,
           relax_seconds = $3,
           attentive_seconds = $4
       WHERE id = $5
       RETURNING *`,
      [stopTime.toISOString(), durationSeconds, relaxSeconds, attentiveSeconds, activeSession.id]
    );

    if (!updatedSession) {
      return { status: 'db_error', error: 'Failed to close sitting session' };
    }

    // Broadcast change immediately to the owner's open dashboard tabs (< 20ms)
    eventBroadcaster.broadcast('stop', { session: updatedSession, durationSeconds }, { userId: updatedSession.user_id ?? null });

    return { status: 'stopped', session: updatedSession, durationSeconds };
  } catch (err: unknown) {
    console.error('[SESSION] Unexpected error closing session:', err);
    return { status: 'db_error', error: err instanceof Error ? err.message : 'Internal server error' };
  }
}

/**
 * Continue the active session after a sit-back-down inside the away grace
 * period (lib/sessionGrace.ts). The session was never closed, so this is a
 * posture transition — but the away window itself must stay unclassified:
 * the completed stretch is flushed up to the away moment (`awaySinceMs`,
 * when vacancy was first detected) and the new stretch starts at the return
 * moment (`returnedAt`, the device's first detection of sitting). That keeps
 * relax/attentive seconds exactly as accurate as a hard close+reopen would
 * have been, while the session — and its duration — continues uninterrupted.
 *
 * Falls back to openSession when nothing is active (the session was closed
 * manually or by the stale-check mid-grace), mirroring setPosture's behavior
 * of opening on a posture report while vacant.
 */
export async function resumePostureAfterAway(
  posture: PostureState,
  returnedAt: Date,
  awaySinceMs: number,
  owner?: SessionOwner
): Promise<SetPostureResult> {
  try {
    const activeSession = await queryOne<SittingSession>(
      `SELECT * FROM sitting_sessions
       WHERE ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`
    );

    // The grace outlived the session — the sit-down simply opens a new one
    if (!activeSession) {
      const opened = await openSession(posture, returnedAt, owner);
      if (opened.status === 'db_error') return opened;
      if (opened.status === 'started') return { status: 'updated', session: opened.session };
      return { status: 'unchanged', session: opened.session };
    }

    // Away time belongs to no posture: flush the running stretch at the
    // departure moment (clamped to the return moment so a quirky device
    // anchor can never double-count), then restart the stretch at the return.
    const flushUntilMs = Math.min(awaySinceMs, returnedAt.getTime());
    const { relaxSeconds, attentiveSeconds } = accumulatePosture(activeSession, new Date(flushUntilMs));
    const returnedIso = returnedAt.toISOString();

    const updatedSession = await queryOne<SittingSession>(
      `UPDATE sitting_sessions
       SET posture_state = $1,
           posture_changed_at = $2,
           relax_seconds = $3,
           attentive_seconds = $4
       WHERE id = $5
       RETURNING *`,
      [posture, returnedIso, relaxSeconds, attentiveSeconds, activeSession.id]
    );

    if (!updatedSession) {
      return { status: 'db_error', error: 'Failed to resume posture' };
    }

    // Push the continuation to the owner's dashboard tabs — carries the
    // (possibly unchanged) posture and the re-anchored totals.
    eventBroadcaster.broadcastEvent('POSTURE_CHANGE', {
      sessionId: updatedSession.id,
      state: posture,
      relaxSeconds,
      attentiveSeconds,
      postureChangedAt: returnedIso,
    }, { userId: updatedSession.user_id ?? null });

    return { status: 'updated', session: updatedSession };
  } catch (err: unknown) {
    console.error('[SESSION] Unexpected error resuming posture after away:', err);
    return { status: 'db_error', error: err instanceof Error ? err.message : 'Internal server error' };
  }
}

export async function getActiveSessionStartedAtMs(): Promise<number | null> {
  if (!isDatabaseConfigured()) return null;

  try {
    const row = await queryOne<{ started_at: string }>(
      `SELECT started_at FROM sitting_sessions
       WHERE ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`
    );
    return row ? new Date(row.started_at).getTime() : null;
  } catch {
    return null;
  }
}

export async function getActiveSessionId(): Promise<string | null> {
  if (!isDatabaseConfigured()) return null;

  try {
    const row = await queryOne<{ id: string }>(
      `SELECT id FROM sitting_sessions
       WHERE ended_at IS NULL
       ORDER BY started_at DESC
       LIMIT 1`
    );
    return row?.id ?? null;
  } catch {
    return null;
  }
}

export async function touchActiveSessionHeartbeat(): Promise<void> {
  if (!isDatabaseConfigured()) return;

  try {
    await query(
      `UPDATE sitting_sessions
       SET last_heartbeat_at = $1
       WHERE id = (
         SELECT id FROM sitting_sessions
         WHERE ended_at IS NULL
         ORDER BY started_at DESC
         LIMIT 1
       )`,
      [new Date().toISOString()]
    );
  } catch (err: unknown) {
    console.error('[SESSION] Heartbeat touch failed:', err);
  }
}
