/**
 * The lock step's post (action.yml runs.post, post-if: always()), at the end
 * of the job, whether it succeeded, failed or was cancelled. Per stage
 * (docs/design.md §4.1):
 * - enqueued: the request was never handed over -> withdraw it
 * - held:     release it, as the release step does. Like the Jenkins client,
 *             which releases at the end of the lock() body whatever the body
 *             did (RemoteLockSession.onBodyFinished).
 * - skipped / released / withdrawn -> nothing to do
 * and it writes a line to the job summary. Nothing here fails the step: a
 * release that does not get through only warns.
 */
import type { Connection, LockApi } from './client.js'
import type { DaemonControl, StopResult } from './daemon.js'
import {
  DAEMON_STOP_TIMEOUT_MS,
  MAX_RELEASE_ATTEMPTS,
  type Timing
} from './defaults.js'
import { readConnection } from './inputs.js'
import type { Io } from './io.js'
import {
  NOT_RELEASED_CONSEQUENCE,
  describeLock,
  releaseLock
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
import { errorMessage, formatDuration } from './util.js'

export interface PostDeps {
  io: Io
  env: NodeJS.ProcessEnv
  clock: Clock
  timing: Timing
  createApi(connection: Connection): LockApi
  daemon: DaemonControl
}

export type PostAction = 'withdraw' | 'release' | 'none'

export function decidePostAction(stage: Stage): PostAction {
  switch (stage) {
    case 'enqueued':
      return 'withdraw'
    case 'held':
      return 'release'
    case 'skipped':
    case 'released':
    case 'withdrawn':
      return 'none'
  }
}

export async function runPost(d: PostDeps): Promise<void> {
  for (const file of locateStateFiles(d)) {
    await handleLock(d, file)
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

async function handleLock(d: PostDeps, file: string): Promise<void> {
  const state = readLockState(file)
  if (!state) {
    d.io.debug(`No lock state at ${file}; nothing to clean up.`)
    return
  }
  const action = decidePostAction(state.stage)

  // The release keeps the daemon heartbeating until the server has answered
  // (releaseLock stops it); a withdrawal stops it first.
  let stop: StopResult | undefined
  if (action === 'withdraw' && state.daemon) {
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

  let result: string
  switch (action) {
    case 'withdraw':
      result = await withdraw(d, state, file)
      break
    case 'release':
      result = await release(d, state, file)
      break
    case 'none':
      result = {
        skipped: 'Skipped (skip-if-locked)',
        released: 'Released',
        withdrawn: 'Withdrawn before hand-over',
        enqueued: '',
        held: ''
      }[state.stage]
      break
  }
  const status =
    stop?.status ??
    (state.daemon ? d.daemon.readStatus(state.daemon) : undefined)
  await d.io.appendSummary(
    summary(d, readLockState(file) ?? state, result, status)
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

/** Nothing has freed the lock yet (or the release step could not): free it now. */
async function release(
  d: PostDeps,
  state: LockState,
  file: string
): Promise<string> {
  const what = describeLock(state.lockId, state)
  const notReleased = 'Not released: STALE until an administrator releases it'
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
    d.io.warning(
      `Could not release ${what} at the end of the job: ${errorMessage(e)}. ${NOT_RELEASED_CONSEQUENCE}`
    )
    return notReleased
  }
  d.io.setSecret(connection.token)
  d.io.info(
    state.releaseError
      ? `Releasing ${what} at the end of the job (the release step could not).`
      : `Releasing ${what} at the end of the job.`
  )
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
  if (outcome.result === 'failed') {
    d.io.warning(`${outcome.message} ${NOT_RELEASED_CONSEQUENCE}`)
    return notReleased
  }
  return 'Released at the end of the job'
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
