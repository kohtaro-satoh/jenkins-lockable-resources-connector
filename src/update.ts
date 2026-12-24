/**
 * The update sub-action (update/action.yml, docs/design.md §5.6): the
 * updateLock step for a resource that a lock of this action holds on the
 * server, through POST /lease/{lockId}/update.
 *
 * Like the plugin's client (RemoteUpdateLockStepExecution), it sends what was
 * given and leaves every check to the server: which options go together, the
 * permission for each option, and that the lock holds the resource. A failure
 * fails the step, as it does in a pipeline. Unlike the plugin's client, a
 * transient failure is retried first, as the release is (§5.4): the update
 * comes out the same however often it is applied.
 */
import { type Connection, type LockApi, RemoteApiError } from './client.js'
import { MAX_RELEASE_ATTEMPTS, type Timing } from './defaults.js'
import { InputError, readUpdateInputs, type UpdateFields } from './inputs.js'
import type { Io } from './io.js'
import { withRetry } from './retry.js'
import type { Clock } from './session.js'
import { errorMessage } from './util.js'

export interface UpdateDeps {
  io: Io
  env: NodeJS.ProcessEnv
  clock: Clock
  timing: Timing
  createApi(connection: Connection): LockApi
}

export async function runUpdate(d: UpdateDeps): Promise<void> {
  let inputs
  try {
    inputs = readUpdateInputs((name) => d.io.getInput(name), d.env)
  } catch (e) {
    if (e instanceof InputError) {
      d.io.setFailed(e.message)
      return
    }
    throw e
  }
  const { lockId, connection, fields } = inputs
  d.io.setSecret(connection.token)
  for (const warning of inputs.warnings) d.io.warning(warning)

  const what = `resource ${fields.resource ?? '(none)'} of lock ${lockId}`
  const api = d.createApi(connection)
  try {
    await withRetry(() => api.update(lockId, { ...fields }), {
      attempts: MAX_RELEASE_ATTEMPTS,
      intervalMs: d.timing.releaseRetryIntervalMs,
      clock: d.clock,
      log: d.io,
      what: `Update of ${what}`
    })
  } catch (e) {
    d.io.setFailed(`Could not update ${what}: ${describeFailure(e)}`)
    return
  }
  for (const line of describeUpdate(fields)) d.io.info(line)
}

/**
 * What the plugin's client says for the two answers that are not about the
 * request itself; anything else is the server's own message.
 */
function describeFailure(e: unknown): string {
  if (e instanceof RemoteApiError) {
    if (e.status === 404 && e.errorCode === undefined) {
      // The server's own 404s carry an errorCode; a bare one is a server that
      // does not know the call at all. The client's hint for it (check the
      // URL, enable the remote API) does not fit here: the lock step reached
      // the same server.
      return 'The server does not support updates (POST /lease/<lockId>/update was not found, HTTP 404): update the Lockable Resources plugin on the server, or check server-url.'
    }
    if (e.status === 410) {
      return `${e.message}. The lock is no longer active on the server (already released, or never acquired), so the resource was not updated.`
    }
  }
  return errorMessage(e)
}

function describeUpdate(fields: UpdateFields): string[] {
  const resource = fields.resource ?? ''
  const lines: string[] = []
  if (fields.disabledCause === null) {
    lines.push(`Resource ${resource} enabled.`)
  } else if (fields.disabledCause !== undefined) {
    lines.push(`Resource ${resource} disabled: ${fields.disabledCause}`)
  }
  lines.push(`Resource ${resource} updated.`)
  return lines
}
