/**
 * The lock step's post (action.yml runs.post, post-if: always()), at the end
 * of the job. Per stage (docs/design.md §4.1):
 * - enqueued: the request was never handed over -> withdraw it
 * - held, and the job succeeded -> release it, like the release step
 * - held, and the job failed or was cancelled (or the release step failed)
 *             -> stop the daemon, do NOT release; the server marks the lease
 *             STALE and an administrator checks the resources. The job has
 *             already failed, so this only warns.
 * - stale:    the release step found it STALE -> make sure the daemon stopped
 * - skipped / released / withdrawn -> nothing to do
 * and it writes a line to the job summary.
 *
 * The job status comes from the job-status input, whose default is the
 * job.status expression: the runner evaluates input defaults again for the
 * post step, after the job's steps have run (docs/testing.md §3, item 7).
 */
import type { Connection, LockApi } from './client.js'
import type { DaemonControl, StopResult } from './daemon.js'
import {
  DAEMON_STOP_TIMEOUT_MS,
  MAX_RELEASE_ATTEMPTS,
  SERVER_STALE_THRESHOLD_MS,
  type Timing
} from './defaults.js'
import { readConnection } from './inputs.js'
import type { Io } from './io.js'
import {
  STALE_CONSEQUENCE,
  capitalize,
  describeLock,
  releaseLock,
  reportHeartbeats
} from './release.js'
import { withRetry } from './retry.js'
import type { Clock } from './session.js'
import {
  type DaemonStatus,
  type LockState,
  STATE_FILE,
  type Stage,
  findActiveStateFiles,
  readLockState,
  stateDir,
  updateLockState
} from './state.js'
import { errorMessage, formatDuration, isoTime } from './util.js'

export interface PostDeps {
  io: Io
  env: NodeJS.ProcessEnv
  clock: Clock
  timing: Timing
  createApi(connection: Connection): LockApi
  daemon: DaemonControl
}

/** The input that carries the job.status expression (action.yml). */
export const JOB_STATUS_INPUT = 'job-status'

export type PostAction = 'withdraw' | 'release' | 'leave' | 'stop-only' | 'none'

export function decidePostAction(
  state: { stage: Stage; releaseError?: string },
  jobStatus: string
): PostAction {
  switch (state.stage) {
    case 'enqueued':
      return 'withdraw'
    case 'held':
      // Only an exact "success": anything else, an unknown value included,
      // leaves the resources for an administrator to check.
      return jobStatus === 'success' && !state.releaseError
        ? 'release'
        : 'leave'
    case 'stale':
      return 'stop-only'
    case 'skipped':
    case 'released':
    case 'withdrawn':
      return 'none'
  }
}

export async function runPost(d: PostDeps): Promise<void> {
  const jobStatus = d.io.getInput(JOB_STATUS_INPUT)
  for (const file of locateStateFiles(d)) {
    await handleLock(d, file, jobStatus)
  }
}

function locateStateFiles(d: PostDeps): string[] {
  const saved = d.io.getState(STATE_FILE)
  if (saved) return [saved]
  // The runner may not have recorded main's saveState (main killed during
  // cancellation); main's state file names the step that wrote it.
  const actionId = d.env.GITHUB_ACTION
  if (!actionId) return []
  const found = findActiveStateFiles(stateDir(d.env), actionId)
  if (found.length > 0) {
    d.io.info(
      `The lock step's saved state is missing; found ${found.length} lock file(s) written by step ${actionId}.`
    )
  }
  return found
}

async function handleLock(
  d: PostDeps,
  file: string,
  jobStatus: string
): Promise<void> {
  const state = readLockState(file)
  if (!state) {
    d.io.debug(`No lock state at ${file}; nothing to clean up.`)
    return
  }
  const action = decidePostAction(state, jobStatus)

  // The release keeps the daemon heartbeating until the server has answered
  // (releaseLock stops it); every other action stops it first.
  let stop: StopResult | undefined
  if (action !== 'none' && action !== 'release' && state.daemon) {
    stop = await d.daemon.stop(
      state.daemon,
      `post (${state.stage})`,
      DAEMON_STOP_TIMEOUT_MS
    )
    if (stop.outcome === 'unconfirmed') {
      d.io.warning(
        `Could not confirm that the heartbeat daemon (pid ${state.daemon.pid}) stopped; the runner terminates it at the end of the job.`
      )
    }
  }

  const daemonStatus = (): DaemonStatus | undefined =>
    stop?.status ??
    (state.daemon ? d.daemon.readStatus(state.daemon) : undefined)

  let result: string
  switch (action) {
    case 'withdraw':
      result = await withdraw(d, state, file)
      break
    case 'release':
      result = await release(d, state, file)
      break
    case 'leave': {
      const status = daemonStatus()
      // (A failed release step has already reported the heartbeats.)
      if (!state.releaseError) reportHeartbeats(d.io, state.lockId, status)
      // Not a failure: the job has already failed (or the release step has).
      d.io.warning(unreleasedMessage(d, state, jobStatus, status))
      result = `Not released (${leaveReason(state, jobStatus)}): STALE, an administrator must release it`
      break
    }
    case 'stop-only':
      result = 'STALE: left for an administrator'
      break
    case 'none':
      result = {
        skipped: 'Skipped (skip-if-locked)',
        released: 'Released',
        withdrawn: 'Withdrawn before hand-over',
        enqueued: '',
        held: '',
        stale: ''
      }[state.stage]
      break
  }
  await d.io.appendSummary(
    summary(d, readLockState(file) ?? state, result, daemonStatus())
  )
}

async function withdraw(
  d: PostDeps,
  state: LockState,
  file: string
): Promise<string> {
  let connection: Connection
  try {
    connection = readConnection((name) => d.io.getInput(name), d.env).connection
  } catch (e) {
    d.io.warning(
      `Could not withdraw lock request ${state.lockId}: ${errorMessage(e)}`
    )
    return 'Withdrawal failed'
  }
  d.io.setSecret(connection.token)
  try {
    await withRetry(() => d.createApi(connection).release(state.lockId), {
      attempts: MAX_RELEASE_ATTEMPTS,
      intervalMs: d.timing.releaseRetryIntervalMs,
      clock: d.clock,
      log: d.io,
      what: `Withdrawal of lock request ${state.lockId}`
    })
  } catch (e) {
    d.io.warning(
      `Could not withdraw lock request ${state.lockId} (${errorMessage(e)}). ` +
        'It stays queued on the server until timeout-for-allocate-resource expires, if one was set.'
    )
    return 'Withdrawal failed'
  }
  updateLockState(file, { stage: 'withdrawn', endedAt: d.clock.now() })
  d.io.info(`Withdrew lock request ${state.lockId} (it was never handed over).`)
  return 'Withdrawn before hand-over'
}

/** The job succeeded and no release step freed the lock: free it now. */
async function release(
  d: PostDeps,
  state: LockState,
  file: string
): Promise<string> {
  const what = describeLock(state.lockId, state)
  let connection: Connection
  try {
    connection = readConnection((name) => d.io.getInput(name), d.env).connection
  } catch (e) {
    if (state.daemon) {
      await d.daemon.stop(
        state.daemon,
        'post: no connection',
        DAEMON_STOP_TIMEOUT_MS
      )
    }
    d.io.setFailed(
      `Could not release ${what} at the end of the job: ${errorMessage(e)}. ${STALE_CONSEQUENCE}`
    )
    return 'Release failed: STALE, an administrator must release it'
  }
  d.io.setSecret(connection.token)
  d.io.info(`The job succeeded; releasing ${what}.`)
  const outcome = await releaseLock({
    io: d.io,
    clock: d.clock,
    timing: d.timing,
    api: d.createApi(connection),
    daemon: d.daemon,
    lockId: state.lockId,
    file,
    state
  })
  switch (outcome.result) {
    case 'released':
      return 'Released at the end of the job'
    case 'already-released':
      return 'Already released on the server'
    case 'stale':
      d.io.setFailed(outcome.message)
      return 'STALE: left for an administrator'
    case 'failed':
      d.io.setFailed(outcome.message)
      return 'Release failed: STALE, an administrator must release it'
  }
}

function leaveReason(state: LockState, jobStatus: string): string {
  if (state.releaseError) return 'release step failed'
  switch (jobStatus) {
    case 'failure':
      return 'job failed'
    case 'cancelled':
      return 'job cancelled'
    case '':
      return 'job status unknown'
    default:
      return `job status ${jobStatus}`
  }
}

function unreleasedMessage(
  d: PostDeps,
  state: LockState,
  jobStatus: string,
  status: DaemonStatus | undefined
): string {
  let why: string
  if (state.releaseError) {
    why = `the release step failed: ${state.releaseError}`
  } else if (jobStatus === 'failure') {
    why = 'the job failed'
  } else if (jobStatus === 'cancelled') {
    why = 'the job was cancelled'
  } else if (jobStatus === '') {
    why = `the job status is unknown (the ${JOB_STATUS_INPUT} input is empty)`
  } else {
    why = `the job status is '${jobStatus}', not success`
  }
  let when: string
  if (status?.terminal === 'LOCK_STALE') {
    when = 'The server already marked the lease STALE.'
  } else {
    const base = status?.lastOkAt ?? state.acquiredAt ?? d.clock.now()
    const eta = base + SERVER_STALE_THRESHOLD_MS
    when =
      eta > d.clock.now()
        ? `Heartbeats have stopped; the server marks the lease STALE at about ${isoTime(eta)}.`
        : `Heartbeats have stopped; the lease has been STALE since about ${isoTime(eta)}.`
  }
  return (
    `${capitalize(describeLock(state.lockId, state))} was not released because ${why}. ${when} ` +
    'The server keeps the resources until an administrator checks them and releases the lease in Jenkins.'
  )
}

function summary(
  d: PostDeps,
  state: LockState,
  result: string,
  status: DaemonStatus | undefined
): string {
  const resources =
    state.resources && state.resources.length > 0
      ? state.resources.map(escapeCell).join(', ')
      : '—'
  const held =
    state.acquiredAt !== undefined
      ? formatDuration((state.endedAt ?? d.clock.now()) - state.acquiredAt)
      : '—'
  const heartbeats = status
    ? `${status.okCount} sent / ${status.failCount} failed`
    : '—'
  return [
    '### Lockable resources',
    '',
    '| Lock ID | Resources | Result | Held | Heartbeats |',
    '| --- | --- | --- | --- | --- |',
    `| \`${escapeCell(state.lockId)}\` | ${resources} | ${escapeCell(result)} | ${held} | ${heartbeats} |`,
    ''
  ].join('\n')
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ')
}
