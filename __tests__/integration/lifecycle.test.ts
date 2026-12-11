/**
 * main -> heartbeat daemon -> update / release -> post as real processes, against the
 * fake server (docs/testing.md §2). Runs the bundles in dist/, so `npm run package`
 * first. The client's intervals are scaled by 0.1 (poll 300 ms, heartbeat 1 s).
 */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest
} from '@jest/globals'
import { FakeServer } from '../support/fake-server.js'
import { FakeRunner, isAlive, sleep, waitFor } from '../support/runner.js'

jest.setTimeout(60_000)

let server: FakeServer
let runner: FakeRunner

beforeEach(async () => {
  server = await FakeServer.start({
    outcome: {
      state: 'ACQUIRED',
      resources: ['printer'],
      lockEnvVars: { PLC: 'printer', PLC0: 'printer', PLC0_PROP_IP: '10.0.0.7' }
    }
  })
  runner = FakeRunner.create()
})

afterEach(async () => {
  try {
    await runner.cleanup()
  } finally {
    // Always: a server left listening keeps Jest from exiting.
    await server.stop()
  }
})

function connection(): Record<string, string> {
  return {
    'server-url': server.url,
    username: server.options.username,
    token: server.options.token
  }
}
const lockInputs = (extra: Record<string, string> = {}) => ({
  ...connection(),
  resource: 'printer',
  variable: 'PLC',
  ...extra
})
const releaseInputs = (lockId: string) => ({
  ...connection(),
  'lock-id': lockId
})
/** The post step gets the lock step's inputs. */
const postInputs = () => lockInputs()

describe('lock -> later steps -> release -> post', () => {
  it('holds the lock with heartbeats and releases it exactly once', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    expect(main.outputs).toMatchObject({
      'lock-id': 'lock-1',
      state: 'ACQUIRED',
      acquired: 'true',
      resources: '["printer"]'
    })
    expect(main.env).toEqual({
      PLC: 'printer',
      PLC0: 'printer',
      PLC0_PROP_IP: '10.0.0.7'
    })
    // ::add-mask:: registers the secret with the runner and is not displayed.
    const visible = main.output
      .split('\n')
      .filter((line) => !line.startsWith('::add-mask::'))
      .join('\n')
    expect(main.output).toContain(`::add-mask::${server.options.token}`)
    expect(visible).not.toContain(server.options.token)
    expect(visible).not.toContain('10.0.0.7')

    const [pid] = runner.daemonPids()
    expect(pid).toBeDefined()
    // The daemon outlives the main step and keeps the lease alive.
    expect(isAlive(pid!)).toBe(true)
    await sleep(2_500)
    expect(server.heartbeats('lock-1')).toBeGreaterThanOrEqual(3)
    expect(server.releases()).toBe(0)

    const release = await runner.run('release', releaseInputs('lock-1'), {
      action: 'release'
    })
    expect(release.code).toBe(0)
    expect(release.output).toMatch(/Released lock lock-1 \(printer\)/)
    // (The fake server is http://, so the clear-text warning is expected.)
    expect(release.output).not.toMatch(/::warning::.*heartbeat/i)
    expect(server.releases('lock-1')).toBe(1)
    await waitFor(() => !isAlive(pid!), 5_000, 'daemon to exit')

    const heartbeats = server.heartbeats('lock-1')
    await sleep(1_500)
    expect(server.heartbeats('lock-1')).toBe(heartbeats)

    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
    expect(server.releases('lock-1')).toBe(1)
    expect(post.summary).toMatch(/\| `lock-1` \| printer \| Released \|/)
    expect(runner.readLockFile('lock-1').stage).toBe('released')
  })

  // The post step does not look at how the job went: a step that failed or a
  // cancelled job ends the same way, like the end of a Jenkins lock() body.
  it('no release step: post releases the lock at the end of the job', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    const [pid] = runner.daemonPids()
    await sleep(1_500)
    expect(server.heartbeats('lock-1')).toBeGreaterThanOrEqual(2)

    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
    expect(post.output).toMatch(
      /Releasing lock lock-1 \(printer\) at the end of the job/
    )
    expect(post.output).toMatch(/Released lock lock-1 \(printer\)/)
    expect(post.output).not.toMatch(/::warning::/)
    expect(server.releases('lock-1')).toBe(1)
    expect(server.record('lock-1')).toMatchObject({
      state: 'FAILED',
      errorCode: 'RELEASED'
    })
    await waitFor(() => !isAlive(pid!), 5_000, 'daemon to exit')
    expect(post.summary).toMatch(
      /\| `lock-1` \| printer \| Released at the end of the job \|/
    )
    expect(runner.readLockFile('lock-1').stage).toBe('released')
  })

  it('a release that does not get through only warns, and post tries again', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    // 20 attempts: the release step gives up; then post gets through.
    server.options.releaseFailures = 20
    const release = await runner.run('release', releaseInputs('lock-1'))
    expect(release.code).toBe(0)
    expect(release.output).not.toMatch(/::error::/)
    expect(release.output).toMatch(
      /::warning::Could not release lock lock-1 \(printer\): .*post step tries the release again/
    )
    expect(runner.readLockFile('lock-1').stage).toBe('held')

    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
    expect(post.output).toMatch(/\(the release step could not\)/)
    expect(server.record('lock-1')).toMatchObject({
      state: 'FAILED',
      errorCode: 'RELEASED'
    })
  })

  it('post finds the lock even when the saved state did not reach it', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    const post = await runner.run('post', postInputs(), { state: {} })
    expect(post.code).toBe(0)
    expect(post.output).toMatch(/saved state is missing/)
    expect(server.releases('lock-1')).toBe(1)
  })
})

describe('skip-if-locked', () => {
  it('succeeds with acquired=false; release and post do nothing', async () => {
    server.options.outcome = { state: 'SKIPPED' }
    const main = await runner.run(
      'main',
      lockInputs({ 'skip-if-locked': 'true' })
    )
    expect(main.code).toBe(0)
    expect(main.outputs).toMatchObject({ state: 'SKIPPED', acquired: 'false' })
    expect(main.env).toEqual({})
    expect(runner.daemonPids()).toEqual([])

    const release = await runner.run('release', releaseInputs('lock-1'))
    expect(release.code).toBe(0)
    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
    expect(server.releases()).toBe(0)
  })
})

describe('before the hand-over', () => {
  it('a cancelled wait leaves nothing queued on the server', async () => {
    server.options.queuedPolls = Number.POSITIVE_INFINITY
    const step = runner.start('main', lockInputs())
    await waitFor(
      () => server.count('GET', /\/acquire\/lock-1\/$/) >= 2,
      10_000,
      'polling'
    )
    step.child.kill('SIGTERM')
    const main = await step.done
    expect(main.code).not.toBe(0)

    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
    if (process.platform !== 'win32') {
      // main withdrew the request itself on SIGTERM.
      expect(main.output).toMatch(/the request was withdrawn/)
      expect(server.releases('lock-1')).toBe(1)
    }
    // On Windows the process is killed outright and post withdraws instead.
    expect(server.releases('lock-1')).toBeGreaterThanOrEqual(1)
    expect(server.record('lock-1')).toMatchObject({
      state: 'FAILED',
      errorCode: 'RELEASED'
    })
  })

  it('a refused request fails at once and leaves nothing behind', async () => {
    server.options.acquireFailures = [
      {
        status: 404,
        errorCode: 'UNKNOWN_RESOURCE',
        message: 'No lockable resource matches the request'
      }
    ]
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(1)
    expect(main.output).toMatch(/UNKNOWN_RESOURCE.*exposeLabel/)
    expect(runner.daemonPids()).toEqual([])
    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
  })

  it('waits out a paused server (503)', async () => {
    server.options.acquireFailures = [
      { status: 503, errorCode: 'ACQUIRES_PAUSED' },
      { status: 503, errorCode: 'ACQUIRES_PAUSED' }
    ]
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    expect(main.output).toMatch(/not accepting new acquire requests/)
    expect(server.count('POST', /\/acquire\/$/)).toBe(3)
  })
})

// The holder's release ends a STALE lease normally (the plugin's design: the
// heartbeats were lost for a while, and only the holder knows the lockId).
describe('a STALE lease (docs/design.md §4.1)', () => {
  it('the release step releases it', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    server.markStale('lock-1')
    // The daemon's next heartbeat is answered 410 LOCK_STALE.
    await waitFor(
      () => runner.daemonPids().every((pid) => !isAlive(pid)),
      5_000,
      'daemon to stop on LOCK_STALE'
    )

    const release = await runner.run('release', releaseInputs('lock-1'))
    expect(release.code).toBe(0)
    expect(release.output).toMatch(/Released lock lock-1 \(printer\)/)
    expect(release.output).toMatch(
      /::warning::The server answered LOCK_STALE to a heartbeat for lock lock-1/
    )
    expect(server.releases('lock-1')).toBe(1)
    expect(server.record('lock-1')).toMatchObject({
      state: 'FAILED',
      errorCode: 'RELEASED'
    })
  })

  it('so does post at the end of the job', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    server.markStale('lock-1')

    const post = await runner.run('post', postInputs(), {
      state: main.state
    })
    expect(post.code).toBe(0)
    expect(post.output).not.toMatch(/::error::/)
    expect(server.releases('lock-1')).toBe(1)
    expect(server.record('lock-1')).toMatchObject({
      state: 'FAILED',
      errorCode: 'RELEASED'
    })
  })
})

describe('update (docs/design.md §5.6)', () => {
  const updateInputs = (inputs: Record<string, string>) => ({
    ...connection(),
    'lock-id': 'lock-1',
    ...inputs
  })

  it('changes a resource the lock holds, until the lock is released', async () => {
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)
    const [pid] = runner.daemonPids()

    const update = await runner.run(
      'update',
      updateInputs({ resource: 'printer', 'disabled-cause': 'broken' }),
      { action: 'update' }
    )
    expect(update.code).toBe(0)
    expect(update.output).toContain('Resource printer disabled: broken')
    expect(server.updates).toEqual([
      {
        lockId: 'lock-1',
        body: { resource: 'printer', disabledCause: 'broken' }
      }
    ])

    // A resource the lock does not hold: the server refuses, the step fails.
    const other = await runner.run(
      'update',
      updateInputs({ resource: 'scanner', 'set-note': 'x' }),
      { action: 'update' }
    )
    expect(other.code).toBe(1)
    expect(other.output).toMatch(
      /::error::Could not update resource scanner of lock lock-1: .*RESOURCE_NOT_HELD/
    )

    // The update leaves the lock and its heartbeats alone.
    expect(isAlive(pid!)).toBe(true)
    expect(server.releases()).toBe(0)

    const post = await runner.run('post', postInputs(), { state: main.state })
    expect(post.code).toBe(0)
    expect(server.releases('lock-1')).toBe(1)

    const late = await runner.run(
      'update',
      updateInputs({ resource: 'printer', enable: 'true' }),
      { action: 'update' }
    )
    expect(late.code).toBe(1)
    expect(late.output).toMatch(
      /::error::Could not update resource printer of lock lock-1: .*HTTP 410.*no longer active/
    )
    expect(server.updates).toHaveLength(1)
  })

  it('a server without the call: the step fails and says to update the plugin', async () => {
    server.options.updateSupported = false
    const main = await runner.run('main', lockInputs())
    expect(main.code).toBe(0)

    const update = await runner.run(
      'update',
      updateInputs({ resource: 'printer', 'disabled-cause': 'broken' }),
      { action: 'update' }
    )
    expect(update.code).toBe(1)
    expect(update.output).toMatch(
      /::error::Could not update resource printer of lock lock-1: The server does not support updates .*HTTP 404\): update the Lockable Resources plugin on the server/
    )
    // Only once: a 404 is not transient.
    expect(server.count('POST', /\/update$/)).toBe(1)
  })
})
