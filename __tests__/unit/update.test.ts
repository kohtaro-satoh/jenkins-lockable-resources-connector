import { describe, expect, it } from '@jest/globals'
import { RemoteApiError } from '../../src/client.js'
import { type UpdateDeps, runUpdate } from '../../src/update.js'
import {
  FAST_TIMING,
  FakeClock,
  FakeIo,
  ScriptedApi
} from '../support/fakes.js'

const INPUTS = {
  'server-url': 'https://jenkins.example.com',
  username: 'robot',
  token: 't0ken',
  'lock-id': 'lock-1',
  resource: 'printer'
}

function setup(inputs: Record<string, string> = {}) {
  const io = new FakeIo({ ...INPUTS, ...inputs })
  const api = new ScriptedApi()
  const clock = new FakeClock()
  const deps: UpdateDeps = {
    io,
    env: {},
    clock,
    timing: FAST_TIMING,
    createApi: () => api
  }
  return { io, api, clock, deps }
}

describe('runUpdate', () => {
  it('sends the options under the lock and logs what was done', async () => {
    const t = setup({ 'disabled-cause': 'flashing failed' })
    await runUpdate(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.calls).toEqual([
      {
        op: 'update',
        arg: {
          lockId: 'lock-1',
          fields: { resource: 'printer', disabledCause: 'flashing failed' }
        }
      }
    ])
    expect(t.io.secrets).toEqual(['t0ken'])
    expect(t.io.messages('info')).toEqual([
      'Resource printer disabled: flashing failed',
      'Resource printer updated.'
    ])
  })

  it('logs an enable', async () => {
    const t = setup({ enable: 'true' })
    await runUpdate(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.calls[0]?.arg).toEqual({
      lockId: 'lock-1',
      fields: { resource: 'printer', disabledCause: null }
    })
    expect(t.io.messages('info')).toEqual([
      'Resource printer enabled.',
      'Resource printer updated.'
    ])
  })

  it('sends the request as it is, without checks of its own', async () => {
    // Options that do not go together, and no resource: the server says so.
    const t = setup({
      resource: '',
      'set-labels': 'a',
      'add-labels': 'b',
      'delete-resource': 'true'
    })
    await runUpdate(t.deps)
    expect(t.api.calls[0]?.arg).toEqual({
      lockId: 'lock-1',
      fields: { setLabels: 'a', addLabels: 'b', deleteResource: true }
    })
  })

  it("fails with the server's message", async () => {
    const t = setup({ 'set-note': 'x' })
    t.api.updateSteps = [
      new RemoteApiError(
        'Remote API request failed: POST /lease/lock-1/update returned HTTP 403 (errorCode=MISSING_PERMISSION, message=User robot lacks the permission for this update: Lockable Resources/Reserve (setNote))',
        403,
        'MISSING_PERMISSION'
      )
    ]
    await runUpdate(t.deps)
    expect(t.api.count('update')).toBe(1)
    expect(t.io.failed).toMatch(
      /^Could not update resource printer of lock lock-1: .*HTTP 403.*Lockable Resources\/Reserve \(setNote\)\)$/
    )
    expect(t.io.messages('info')).toEqual([])
  })

  it.each([
    [400, 'INVALID_REQUEST'],
    [404, 'RESOURCE_NOT_HELD'],
    [409, 'UPDATE_REJECTED']
  ])('does not retry %i %s', async (status, code) => {
    const t = setup()
    t.api.updateSteps = [new RemoteApiError(`HTTP ${status}`, status, code)]
    await runUpdate(t.deps)
    expect(t.api.count('update')).toBe(1)
    expect(t.io.failed).toBe(
      `Could not update resource printer of lock lock-1: HTTP ${status}`
    )
  })

  it('says that the lock is no longer active on 410', async () => {
    const t = setup()
    t.api.updateSteps = [new RemoteApiError('HTTP 410', 410, 'LOCK_NOT_FOUND')]
    await runUpdate(t.deps)
    expect(t.api.count('update')).toBe(1)
    expect(t.io.failed).toMatch(
      /HTTP 410\. The lock is no longer active on the server .*the resource was not updated\.$/
    )
  })

  it('says that the server is too old on a 404 without errorCode', async () => {
    const t = setup()
    t.api.updateSteps = [new RemoteApiError('HTTP 404', 404)]
    await runUpdate(t.deps)
    expect(t.io.failed).toMatch(
      /: The server does not support updates \(POST \/lease\/<lockId>\/update was not found, HTTP 404\): update the Lockable Resources plugin on the server, or check server-url\.$/
    )
  })

  it('retries transient failures, as the release does', async () => {
    const t = setup({ 'disabled-cause': 'broken' })
    const down = new RemoteApiError('down', -1)
    t.api.updateSteps = [down, new RemoteApiError('busy', 503), undefined]
    await runUpdate(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.count('update')).toBe(3)
    expect(t.clock.sleeps).toEqual([3000, 3000])
    expect(t.io.messages('warning')).toEqual([])
  })

  it('gives up after 20 attempts and fails', async () => {
    const t = setup()
    t.api.updateSteps = [new RemoteApiError('down', -1)]
    await runUpdate(t.deps)
    expect(t.api.count('update')).toBe(20)
    expect(t.io.failed).toBe(
      'Could not update resource printer of lock lock-1: down'
    )
    expect(
      t.io
        .messages('info')
        .filter((m) => /failed \(attempt \d+\/20\); retrying/.test(m))
    ).toHaveLength(19)
  })

  it('fails on an input error without sending anything', async () => {
    const t = setup({ enable: 'true', 'disabled-cause': 'x' })
    await runUpdate(t.deps)
    expect(t.io.failed).toMatch(/can not be given together/)
    expect(t.api.calls).toEqual([])
  })

  it('needs lock-id', async () => {
    const t = setup({ 'lock-id': '' })
    await runUpdate(t.deps)
    expect(t.io.failed).toMatch(/'lock-id' is empty/)
    expect(t.api.calls).toEqual([])
  })
})
