import { afterEach, beforeEach, describe, expect, it } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RemoteApiError } from '../../src/client.js'
import { type PostDeps, decidePostAction, runPost } from '../../src/post.js'
import {
  type LockState,
  readLockState,
  stateFilePath,
  writeLockState
} from '../../src/state.js'
import {
  FAST_TIMING,
  FakeClock,
  FakeDaemon,
  FakeIo,
  ScriptedApi
} from '../support/fakes.js'

let temp: string
const INPUTS = {
  'server-url': 'https://jenkins.example.com',
  username: 'robot',
  token: 't0ken',
  resource: 'printer'
}
const DAEMON = {
  pid: 4242,
  statusFile: '/x/status.json',
  logFile: '/x/log',
  stopFile: '/x/stop'
}

beforeEach(() => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'jlrc-post-'))
})
afterEach(() => {
  fs.rmSync(temp, { recursive: true, force: true })
})

function setup(
  stage: LockState['stage'] | undefined,
  options: {
    saved?: boolean
    extra?: Partial<LockState>
    /** The job-status input; default failure. */
    jobStatus?: string
  } = {}
) {
  const io = new FakeIo({
    ...INPUTS,
    'job-status': options.jobStatus ?? 'failure'
  })
  const api = new ScriptedApi()
  api.statusSteps = [{ lockId: 'lock-1', state: 'ACQUIRED' }]
  const daemon = new FakeDaemon()
  const clock = new FakeClock()
  const events: string[] = []
  const origRelease = api.release.bind(api)
  api.release = async (id) => {
    events.push('release')
    return origRelease(id)
  }
  const origStop = daemon.stop.bind(daemon)
  daemon.stop = async (info, reason) => {
    events.push(`stop:${reason}`)
    return origStop(info, reason)
  }
  let created = 0
  const stateFile = stateFilePath(
    path.join(temp, 'lockable-resources'),
    'lock-1'
  )
  if (stage) {
    writeLockState(stateFile, {
      version: 1,
      lockId: 'lock-1',
      stage,
      actionId: 'lock',
      serverUrl: 'https://jenkins.example.com',
      description: "resource 'printer'",
      enqueuedAt: clock.now() - 60_000,
      ...(stage === 'enqueued'
        ? {}
        : { acquiredAt: clock.now() - 30_000, resources: ['printer'] }),
      daemon: DAEMON,
      ...options.extra
    })
    if (options.saved !== false) io.state['state-file'] = stateFile
  }
  const deps: PostDeps = {
    io,
    env: { RUNNER_TEMP: temp, GITHUB_ACTION: 'lock' },
    clock,
    timing: FAST_TIMING,
    createApi: () => {
      created++
      return api
    },
    daemon
  }
  return {
    io,
    api,
    daemon,
    clock,
    events,
    stateFile,
    deps,
    created: () => created
  }
}

describe('decidePostAction', () => {
  it.each([
    ['enqueued', 'success', 'withdraw'],
    ['enqueued', 'failure', 'withdraw'],
    ['held', 'success', 'release'],
    ['held', 'failure', 'leave'],
    ['held', 'cancelled', 'leave'],
    ['held', '', 'leave'],
    ['held', 'Success', 'leave'],
    ['stale', 'success', 'stop-only'],
    ['skipped', 'success', 'none'],
    ['released', 'failure', 'none'],
    ['withdrawn', 'cancelled', 'none']
  ] as const)('%s, job %j -> %s', (stage, jobStatus, action) => {
    expect(decidePostAction({ stage }, jobStatus)).toBe(action)
  })

  it('never releases after a failed release step', () => {
    expect(
      decidePostAction({ stage: 'held', releaseError: 'down' }, 'success')
    ).toBe('leave')
  })
})

describe('runPost: held, the job succeeded', () => {
  it('releases, then stops the daemon (in that order)', async () => {
    const t = setup('held', { jobStatus: 'success' })
    await runPost(t.deps)

    expect(t.io.failed).toBeUndefined()
    expect(t.events).toEqual(['release', 'stop:released'])
    expect(t.api.count('status')).toBe(1)
    expect(t.api.count('release')).toBe(1)
    expect(t.io.secrets).toContain('t0ken')
    expect(readLockState(t.stateFile)?.stage).toBe('released')
    expect(t.io.messages('info')).toEqual(
      expect.arrayContaining([
        'The job succeeded; releasing lock lock-1 (printer).',
        'Released lock lock-1 (printer) after holding it for 30s.'
      ])
    )
    expect(t.io.summaries.join('')).toMatch(
      /\| `lock-1` \| printer \| Released at the end of the job \| 30s \| 1 sent \/ 0 failed \|/
    )
  })

  it('retries transient failures while the daemon keeps heartbeating', async () => {
    const t = setup('held', { jobStatus: 'success' })
    t.api.releaseSteps = [new RemoteApiError('down', -1), undefined]
    await runPost(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.events).toEqual(['release', 'release', 'stop:released'])
  })

  it('does not release a STALE lease, and fails the step', async () => {
    const t = setup('held', { jobStatus: 'success' })
    t.api.statusSteps = [{ lockId: 'lock-1', state: 'STALE' }]
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(0)
    expect(t.daemon.stopped).toHaveLength(1)
    expect(t.io.failed).toMatch(
      /lock-1 \(printer\) is STALE on the server.*an administrator must/
    )
    expect(readLockState(t.stateFile)?.stage).toBe('stale')
    expect(t.io.summaries.join('')).toMatch(/STALE: left for an administrator/)
  })

  it('a release that keeps failing fails the step (-> STALE)', async () => {
    const t = setup('held', { jobStatus: 'success' })
    t.api.releaseSteps = [new RemoteApiError('down', -1)]
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(20)
    expect(t.events.at(-1)).toBe('stop:release failed')
    expect(t.io.failed).toMatch(
      /Release of lock lock-1 \(printer\) failed.*STALE/
    )
    expect(t.io.summaries.join('')).toMatch(
      /Release failed: STALE, an administrator must release it/
    )
  })

  it('accepts a lease already released on the server', async () => {
    const t = setup('held', { jobStatus: 'success' })
    t.api.statusSteps = [
      { lockId: 'lock-1', state: 'FAILED', errorCode: 'RELEASED' }
    ]
    await runPost(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.count('release')).toBe(0)
    expect(readLockState(t.stateFile)?.stage).toBe('released')
  })

  it('without the connection inputs: stops the daemon and fails', async () => {
    const t = setup('held', { jobStatus: 'success' })
    t.io.inputs.token = ''
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.daemon.stopped).toHaveLength(1)
    expect(t.io.failed).toMatch(
      /Could not release lock lock-1 \(printer\) at the end of the job: Input 'token' is empty/
    )
  })

  it('finds the lock by step id when the saved state is missing', async () => {
    const t = setup('held', { saved: false, jobStatus: 'success' })
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(1)
    expect(t.io.failed).toBeUndefined()
  })
})

describe('runPost: held, the job did not succeed', () => {
  it('failure: stops the daemon, sends NO release, only warns', async () => {
    const t = setup('held')
    t.daemon.status = { ...t.daemon.status, lastOkAt: t.clock.now() - 5_000 }
    await runPost(t.deps)

    expect(t.api.calls).toEqual([])
    expect(t.created()).toBe(0)
    expect(t.daemon.stopped).toEqual([{ info: DAEMON, reason: 'post (held)' }])
    expect(t.io.failed).toBeUndefined()
    const eta = new Date(t.clock.now() - 5_000 + 60_000).toISOString()
    expect(t.io.messages('warning')).toEqual([
      'Lock lock-1 (printer) was not released because the job failed. ' +
        `Heartbeats have stopped; the server marks the lease STALE at about ${eta}. ` +
        'The server keeps the resources until an administrator checks them and releases the lease in Jenkins.'
    ])
    expect(t.io.summaries.join('')).toMatch(
      /\| `lock-1` \| printer \| Not released \(job failed\): STALE, an administrator must release it \| 30s \| 1 sent \/ 0 failed \|/
    )
    expect(readLockState(t.stateFile)?.stage).toBe('held')
  })

  it.each([
    ['cancelled', 'because the job was cancelled', 'job cancelled'],
    ['', 'because the job status is unknown', 'job status unknown'],
    [
      'skipped',
      "because the job status is 'skipped', not success",
      'job status skipped'
    ]
  ])('job status %j: leaves it STALE', async (jobStatus, why, result) => {
    const t = setup('held', { jobStatus })
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.daemon.stopped).toHaveLength(1)
    expect(t.io.failed).toBeUndefined()
    expect(t.io.messages('warning').join('\n')).toContain(why)
    expect(t.io.summaries.join('')).toContain(`Not released (${result})`)
  })

  it('after a failed release step: says so, even if the job succeeded', async () => {
    const t = setup('held', {
      jobStatus: 'success',
      extra: { releaseError: 'Release of lock lock-1 failed: down' }
    })
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.io.failed).toBeUndefined()
    expect(t.io.messages('warning')).toEqual([
      expect.stringMatching(
        /not released because the release step failed: Release of lock lock-1 failed: down/
      )
    ])
  })

  it('already STALE according to the daemon', async () => {
    const t = setup('held')
    t.daemon.status = { ...t.daemon.status, terminal: 'LOCK_STALE' }
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.io.messages('warning').join('\n')).toMatch(
      /already marked the lease STALE/
    )
  })

  it('finds the lock by step id when the saved state is missing', async () => {
    const t = setup('held', { saved: false })
    await runPost(t.deps)
    expect(t.daemon.stopped).toHaveLength(1)
    expect(t.io.messages('warning').join('\n')).toMatch(/was not released/)
  })
})

describe('runPost: other stages', () => {
  it.each(['success', 'failure'])(
    'enqueued (job %s): withdraws the request',
    async (jobStatus) => {
      const t = setup('enqueued', { jobStatus })
      await runPost(t.deps)
      expect(t.io.failed).toBeUndefined()
      expect(t.api.count('status')).toBe(0)
      expect(t.api.count('release')).toBe(1)
      expect(t.io.secrets).toContain('t0ken')
      expect(t.daemon.stopped).toHaveLength(1)
      expect(readLockState(t.stateFile)?.stage).toBe('withdrawn')
    }
  )

  it('enqueued: a failed withdrawal is a warning, not a failure', async () => {
    const t = setup('enqueued')
    t.api.releaseSteps = [new RemoteApiError('down', -1)]
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(20)
    expect(t.io.failed).toBeUndefined()
    expect(t.io.messages('warning').at(-1)).toMatch(
      /Could not withdraw lock request lock-1.*stays queued/
    )
    expect(readLockState(t.stateFile)?.stage).toBe('enqueued')
  })

  it.each(['success', 'failure'])(
    'stale (job %s): makes sure the daemon stopped, nothing else',
    async (jobStatus) => {
      const t = setup('stale', { jobStatus })
      await runPost(t.deps)
      expect(t.api.calls).toEqual([])
      expect(t.daemon.stopped).toHaveLength(1)
      expect(t.io.failed).toBeUndefined()
    }
  )

  it.each(['released', 'skipped', 'withdrawn'] as const)(
    '%s: nothing to do',
    async (stage) => {
      const t = setup(stage, { jobStatus: 'success' })
      await runPost(t.deps)
      expect(t.api.calls).toEqual([])
      expect(t.daemon.stopped).toEqual([])
      expect(t.io.failed).toBeUndefined()
      expect(t.io.summaries).toHaveLength(1)
    }
  )

  it('ignores lock files of other steps', async () => {
    const t = setup('held', {
      saved: false,
      jobStatus: 'success',
      extra: { actionId: 'other-step' }
    })
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.daemon.stopped).toEqual([])
    expect(t.io.failed).toBeUndefined()
  })

  it('does nothing when no request was made', async () => {
    const t = setup(undefined, { jobStatus: 'success' })
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.io.failed).toBeUndefined()
    expect(t.io.summaries).toEqual([])
  })
})
