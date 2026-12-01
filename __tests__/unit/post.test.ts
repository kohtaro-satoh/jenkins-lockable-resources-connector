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
  } = {}
) {
  const io = new FakeIo({ ...INPUTS })
  const api = new ScriptedApi()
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
    ['enqueued', 'withdraw'],
    ['held', 'release'],
    ['skipped', 'none'],
    ['released', 'none'],
    ['withdrawn', 'none']
  ] as const)('%s -> %s', (stage, action) => {
    expect(decidePostAction(stage)).toBe(action)
  })
})

// The post step does not know (or ask) how the job went: a held lock is
// released at the end of the job, like at the end of a Jenkins lock() body.
describe('runPost: held', () => {
  it('releases, then stops the daemon (in that order)', async () => {
    const t = setup('held')
    await runPost(t.deps)

    expect(t.io.failed).toBeUndefined()
    expect(t.events).toEqual(['release', 'stop:released'])
    expect(t.api.count('status')).toBe(0)
    expect(t.api.count('release')).toBe(1)
    expect(t.io.secrets).toContain('t0ken')
    expect(readLockState(t.stateFile)?.stage).toBe('released')
    expect(t.io.messages('info')).toEqual(
      expect.arrayContaining([
        'Releasing lock lock-1 (printer) at the end of the job.',
        'Released lock lock-1 (printer) after holding it for 30s.'
      ])
    )
    expect(t.io.messages('warning')).toEqual([])
    expect(t.io.summaries.join('')).toMatch(
      /\| `lock-1` \| printer \| Released at the end of the job \| 30s \| 1 sent \/ 0 failed \|/
    )
  })

  it('retries transient failures while the daemon keeps heartbeating', async () => {
    const t = setup('held')
    t.api.releaseSteps = [new RemoteApiError('down', -1), undefined]
    await runPost(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.events).toEqual(['release', 'release', 'stop:released'])
  })

  it('releases a lease that went STALE while the job ran', async () => {
    const t = setup('held')
    t.daemon.status = {
      ...t.daemon.status,
      terminal: 'LOCK_STALE',
      terminalAt: t.clock.now() - 10_000
    }
    await runPost(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.count('release')).toBe(1)
    expect(readLockState(t.stateFile)?.stage).toBe('released')
    expect(t.io.messages('warning')).toEqual([
      expect.stringMatching(
        /answered LOCK_STALE.*a release from this job still ends it normally/
      )
    ])
  })

  it('a release that keeps failing only warns (-> STALE)', async () => {
    const t = setup('held')
    t.api.releaseSteps = [new RemoteApiError('down', -1)]
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(20)
    expect(t.events.at(-1)).toBe('stop:release failed')
    expect(t.io.failed).toBeUndefined()
    expect(t.io.messages('warning')).toEqual([
      expect.stringMatching(
        /Could not release lock lock-1 \(printer\): .*marks the lease STALE.*until an administrator releases/
      )
    ])
    expect(t.io.summaries.join('')).toMatch(
      /Not released: STALE until an administrator releases it/
    )
    expect(readLockState(t.stateFile)?.stage).toBe('held')
  })

  it('a permanent refusal (403) only warns', async () => {
    const t = setup('held')
    t.api.releaseSteps = [new RemoteApiError('forbidden', 403)]
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(1)
    expect(t.io.failed).toBeUndefined()
    expect(t.io.messages('warning').at(-1)).toMatch(/forbidden/)
  })

  it('without the connection inputs: stops the daemon and only warns', async () => {
    const t = setup('held')
    t.io.inputs.token = ''
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.daemon.stopped).toHaveLength(1)
    expect(t.io.failed).toBeUndefined()
    expect(t.io.messages('warning')).toEqual([
      expect.stringMatching(
        /Could not release lock lock-1 \(printer\) at the end of the job: Input 'token' is empty/
      )
    ])
  })

  it('tries again after a failed release step', async () => {
    const t = setup('held', {
      extra: { releaseError: 'Could not release lock lock-1: down.' }
    })
    await runPost(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.count('release')).toBe(1)
    expect(t.io.messages('info')).toContain(
      'Releasing lock lock-1 (printer) at the end of the job (the release step could not).'
    )
    expect(readLockState(t.stateFile)?.stage).toBe('released')
  })

  it('finds the lock by step id when the saved state is missing', async () => {
    const t = setup('held', { saved: false })
    await runPost(t.deps)
    expect(t.api.count('release')).toBe(1)
    expect(t.io.failed).toBeUndefined()
  })
})

describe('runPost: other stages', () => {
  it('enqueued: withdraws the request', async () => {
    const t = setup('enqueued')
    await runPost(t.deps)
    expect(t.io.failed).toBeUndefined()
    expect(t.api.count('status')).toBe(0)
    expect(t.api.count('release')).toBe(1)
    expect(t.io.secrets).toContain('t0ken')
    expect(t.daemon.stopped).toHaveLength(1)
    expect(readLockState(t.stateFile)?.stage).toBe('withdrawn')
  })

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

  it.each(['released', 'skipped', 'withdrawn'] as const)(
    '%s: nothing to do',
    async (stage) => {
      const t = setup(stage)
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
      extra: { actionId: 'other-step' }
    })
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.daemon.stopped).toEqual([])
    expect(t.io.failed).toBeUndefined()
  })

  it('does nothing when no request was made', async () => {
    const t = setup(undefined)
    await runPost(t.deps)
    expect(t.api.calls).toEqual([])
    expect(t.io.failed).toBeUndefined()
    expect(t.io.summaries).toEqual([])
  })
})
