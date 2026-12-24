#!/usr/bin/env node
// The judge of .github/workflows/e2e.yml (docs/testing.md §4). Some cases fail
// on purpose (a step fails while the lock is held), so the run's colour cannot
// come from the jobs themselves. This compares every job and the
// steps that matter (post steps included) with what the design expects, reads
// the job logs for the messages users rely on, and checks the server's audit
// trail: no resource was ever held twice, and the queue order was kept.
//
// Environment: GH_TOKEN (actions: read), GITHUB_REPOSITORY, GITHUB_RUN_ID,
// GITHUB_RUN_ATTEMPT, GITHUB_STEP_SUMMARY, E2E_SINCE, E06P_HIGH, E06P_LOW,
// E2E_VERSION, E2E_UPDATE, plus what e2e.mjs needs for the audit trail.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const OSES = ['ubuntu', 'windows', 'macos']
// The server has POST /lease/{lockId}/update: E21-E23 run, E24 does not.
const UPDATE = process.env.E2E_UPDATE === 'true'
const PROPERTY_VALUE = /203\.0\.113\.\d+/g
const RELEASING_AT_END =
  /Releasing lock \S+ \(e2e-fail-\d\) at the end of the job/

// Expected conclusions. Jobs that fail on purpose carry job-level
// continue-on-error in the workflow, so the run stays green when they do.
const EXPECTED = [
  { job: 'preflight' },
  ...OSES.map((os) => ({
    job: `E01 E02 E10 (${os})`,
    steps: {
      'Post E01 lock': 'success',
      'Post E02 lock': 'success',
      'Post E10 lock': 'success'
    },
    logs: [
      {
        what: 'E02: the lock step prints no property value',
        from: 'E02-lock',
        to: 'E02-lock-end',
        excludes: [PROPERTY_VALUE]
      }
    ]
  })),
  {
    job: 'E03 E04 E05 E13',
    steps: { 'E04 must be skipped': 'skipped' },
    logs: [
      {
        what: 'E05: LOCK_WAIT_TIMEOUT named',
        from: 'E05-lock',
        to: 'E05-lock-end',
        includes: [/LOCK_WAIT_TIMEOUT/]
      },
      {
        what: 'E13: unexposed resource -> 404 + exposeLabel hint',
        from: 'E13-unexposed',
        to: 'E13-bad-token',
        includes: [/HTTP 404/, /exposeLabel/]
      },
      {
        what: 'E13: wrong token -> 401 + API token hint',
        from: 'E13-bad-token',
        to: 'E13-norights',
        includes: [/HTTP 401/, /API token, not a password/]
      },
      {
        what: 'E13: no RemoteUse -> 403 + permission hint',
        from: 'E13-norights',
        to: 'E13-http',
        includes: [/HTTP 403/, /RemoteUse/]
      },
      {
        what: 'E13: http:// -> redirect hint',
        from: 'E13-http',
        to: 'E13-context-path',
        includes: [/redirected/, /set server-url to the final URL/]
      },
      {
        what: 'E13: wrong context path -> 404 + server-url hint',
        from: 'E13-context-path',
        to: 'E13-end',
        includes: [/HTTP 404/, /context path/]
      }
    ]
  },
  ...[1, 2, 3, 4].map((n) => ({ job: `E06 (${n})` })),
  { job: 'E06p holder' },
  { job: 'E06p low (priority 0)' },
  { job: 'E06p high (priority 10)' },
  { job: 'E07' },
  ...OSES.map((os) => ({
    job: `E08 (${os})`,
    steps: { 'E08 check withdrawn': 'success' }
  })),
  {
    job: 'E09',
    conclusion: 'failure',
    steps: {
      'E09 fail on purpose': 'failure',
      'E09 release (skipped)': 'skipped',
      'Post E09 lock': 'success'
    },
    logs: [
      {
        what: 'E09: post releases the lock although the job failed',
        from: 'E09-post',
        to: 'E09-end',
        includes: [RELEASING_AT_END, /Released lock/],
        excludes: [/Could not release/]
      }
    ]
  },
  {
    job: 'E11',
    steps: {
      'E11 work, no release step': 'success',
      'Post E11 lock': 'success'
    },
    logs: [
      {
        what: 'E11: post releases the lock (no release step)',
        from: 'E11-post',
        to: 'E11-end',
        includes: [RELEASING_AT_END, /Released lock/],
        excludes: [/Could not release/]
      }
    ]
  },
  {
    job: 'E15',
    conclusion: 'failure',
    steps: {
      'E15 held step times out': 'failure',
      'E15 release (skipped)': 'skipped',
      'Post E15 lock': 'success'
    },
    logs: [
      {
        what: 'E15: post releases the lock after a step timed out',
        from: 'E15-post',
        to: 'E15-end',
        includes: [RELEASING_AT_END, /Released lock/],
        excludes: [/Could not release/]
      }
    ]
  },
  {
    job: 'E16',
    conclusion: 'failure',
    steps: {
      'E16 fail on purpose': 'failure',
      'E16 release (always)': 'success',
      'E16 check free': 'success',
      'Post E16 lock': 'success'
    }
  },
  {
    job: 'E17',
    steps: {
      'E17 wait for STALE': 'success',
      'E17 release (ends the STALE lease)': 'success',
      'E17 check free': 'success',
      'Post E17 lock': 'success'
    },
    logs: [
      {
        what: 'E17: the release step ends a STALE lease',
        from: 'E17-release',
        to: 'E17-release-end',
        includes: [/Released lock/],
        excludes: [/Could not release/]
      }
    ]
  },
  {
    job: 'E19',
    steps: {
      'E19 wait for STALE': 'success',
      'Post E19 lock': 'success'
    },
    logs: [
      {
        what: 'E19: post ends a STALE lease at the end of the job',
        from: 'E19-post',
        to: 'E19-end',
        includes: [RELEASING_AT_END, /Released lock/],
        excludes: [/Could not release/]
      }
    ]
  },
  {
    job: 'E20',
    steps: {
      'E20 cut the server off until the end of the job': 'success',
      // A release that cannot get through only warns.
      'Post E20 lock': 'success'
    },
    logs: [
      {
        what: 'E20: post retries, then only warns; the lease is left STALE',
        from: 'E20-post',
        to: 'E20-end',
        includes: [
          RELEASING_AT_END,
          /Release of lock \S+ failed \(attempt \d+\/20\); retrying/,
          /Could not release lock .*marks the lease STALE/
        ],
        excludes: [/Released lock/]
      }
    ],
    // GitHub keeps 10 warning annotations per step: the retries must not
    // push this one out (they are info lines).
    annotations: [
      {
        what: 'E20: the "could not release" warning is an annotation',
        level: 'warning',
        message: /Could not release lock .*marks the lease STALE/
      }
    ]
  },
  {
    job: 'E18',
    logs: [
      {
        what: 'E18: heartbeat failures while cut off',
        from: 'E18-cut',
        to: 'E18-release',
        includes: [/failCount=[1-9]/]
      },
      {
        what: 'E18: release retried until the network was back',
        from: 'E18-release',
        to: 'E18-release-end',
        includes: [/failed \(attempt \d+\/\d+\); retrying/]
      }
    ]
  },
  {
    job: 'E12',
    logs: [
      {
        what: 'E12: waited out the paused server',
        from: 'E12-lock',
        to: 'E12-lock-end',
        includes: [/not accepting new acquire requests/]
      }
    ]
  },
  ...(UPDATE
    ? [
        {
          job: 'E21',
          conclusion: 'failure',
          steps: {
            'E21 fail on purpose': 'failure',
            'E21 disable (if failure)': 'success',
            'E21 check disabled and still held': 'success',
            'Post E21 lock': 'success'
          },
          logs: [
            {
              what: 'E21: disabled by an if: failure() step',
              from: 'E21-update',
              to: 'E21-update-end',
              includes: [
                /Resource e2e-update-2 disabled: E2E run \d+ found it broken/
              ]
            },
            {
              what: 'E21: post releases the disabled resource',
              from: 'E21-post',
              to: 'NO-SUCH-MARK',
              includes: [/Released lock \S+ \(e2e-update-2\)/],
              excludes: [/Could not release/]
            }
          ]
        },
        {
          job: 'E22 E23',
          steps: {
            'E22 check disabled and still held': 'success',
            'E22 check enabled': 'success',
            // The refused steps carry continue-on-error, so the API reports
            // them as success; the check step tests their outcome.
            'E23 check (all three refused, nothing changed)': 'success'
          },
          logs: [
            {
              what: 'E22: disabled while held',
              from: 'E22-disable',
              to: 'E22-disable-end',
              includes: [
                /Resource e2e-update-1 disabled: E22 disabled while held/
              ]
            },
            {
              what: 'E23: 403 names the missing permission',
              from: 'E23-permission',
              to: 'E23-not-held',
              includes: [
                /HTTP 403/,
                /MISSING_PERMISSION/,
                /Lockable Resources\/Reserve \(setNote\)/
              ]
            },
            {
              what: 'E23: 404 for a resource the lock does not hold',
              from: 'E23-not-held',
              to: 'E23-released',
              includes: [/HTTP 404/, /RESOURCE_NOT_HELD/]
            },
            {
              what: 'E23: 410 after the release',
              from: 'E23-released',
              to: 'E23-end',
              includes: [/HTTP 410/, /no longer active on the server/]
            }
          ]
        }
      ]
    : [
        {
          job: 'E24',
          steps: {
            // continue-on-error: the check step tests the update's outcome.
            'E24 check': 'success'
          },
          logs: [
            {
              what: 'E24: an older server -> update the plugin',
              from: 'E24-update',
              to: 'E24-update-end',
              includes: [
                /The server does not support updates/,
                /update the Lockable Resources plugin on the server/
              ]
            }
          ]
        }
      ]),
  { job: 'verify-failures' }
]

const results = []
const record = (what, ok, detail = '') => results.push({ what, ok, detail })

async function gh(url) {
  const res = await fetch(`https://api.github.com${url}`, {
    headers: {
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      accept: 'application/vnd.github+json'
    }
  })
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`)
  return url.endsWith('/logs') ? await res.text() : await res.json()
}

/**
 * The steps between the "E2E-MARK <from>" output line and the step that prints
 * "E2E-MARK <to>". It ends where that step begins (its "##[group]Run" header):
 * the runner lists the GITHUB_ENV variables in every step's header, and those
 * lines are the runner's, not the action's.
 */
function section(log, from, to) {
  const lines = log.split(/\r?\n/)
  const isMark = (line, name) =>
    new RegExp(`E2E-MARK ${name}$`).test(line) && !line.includes('echo')
  const start = lines.findIndex((l) => isMark(l, from))
  if (start < 0) return undefined
  let end = lines.findIndex((l, i) => i > start && isMark(l, to))
  if (end < 0) return lines.slice(start).join('\n')
  for (let i = end; i > start; i--) {
    if (lines[i].includes('##[group]Run ')) {
      end = i
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

async function checkJobs() {
  const { repo, run, attempt } = {
    repo: process.env.GITHUB_REPOSITORY,
    run: process.env.GITHUB_RUN_ID,
    attempt: process.env.GITHUB_RUN_ATTEMPT ?? 1
  }
  const { jobs } = await gh(
    `/repos/${repo}/actions/runs/${run}/attempts/${attempt}/jobs?per_page=100`
  )
  for (const exp of EXPECTED) {
    const job = jobs.find((j) => j.name === exp.job)
    if (!job) {
      record(`${exp.job}: ran`, false, 'job not found')
      continue
    }
    const want = exp.conclusion ?? 'success'
    record(
      `${exp.job}: job ${want}`,
      job.conclusion === want,
      `got ${job.conclusion}`
    )
    for (const [name, wantStep] of Object.entries(exp.steps ?? {})) {
      const step = job.steps.find((s) => s.name === name)
      record(
        `${exp.job}: "${name}" ${wantStep}`,
        step?.conclusion === wantStep,
        step ? `got ${step.conclusion}` : 'step not found'
      )
    }
    // A job that never ran (no runner, say) has no log: record that and go
    // on with the other jobs.
    try {
      if (exp.logs || exp.job.startsWith('E01 E02 E10')) {
        const log = await gh(`/repos/${repo}/actions/jobs/${job.id}/logs`)
        for (const l of exp.logs ?? []) {
          const text = section(log, l.from, l.to)
          if (text === undefined) {
            record(
              `${exp.job}: ${l.what}`,
              false,
              `marker ${l.from} not in the log`
            )
            continue
          }
          const missing = (l.includes ?? [])
            .filter((re) => !re.test(text))
            .map(String)
          const present = (l.excludes ?? [])
            .filter((re) => re.test(text))
            .map(String)
          record(
            `${exp.job}: ${l.what}`,
            missing.length === 0 && present.length === 0,
            [
              ...missing.map((m) => `missing ${m}`),
              ...present.map((p) => `found ${p}`)
            ].join('; ')
          )
        }
        if (exp.job.startsWith('E01 E02 E10')) {
          // Not the action's doing, but users should know: the runner lists the
          // variables of GITHUB_ENV in the header of every later step.
          const after = section(log, 'E02-lock-end', 'NO-SUCH-MARK') ?? ''
          const n = (after.match(PROPERTY_VALUE) ?? []).length
          record(
            `${exp.job}: (info) property values in later steps' log headers`,
            true,
            `${n} occurrence(s)`
          )
        }
      }
      for (const a of exp.annotations ?? []) {
        const list = await gh(
          `/repos/${repo}/check-runs/${job.id}/annotations?per_page=100`
        )
        const found = list.some(
          (x) => x.annotation_level === a.level && a.message.test(x.message)
        )
        record(
          `${exp.job}: ${a.what}`,
          found,
          found ? '' : `${list.length} annotations, none matching ${a.message}`
        )
      }
    } catch (e) {
      record(`${exp.job}: logs and annotations`, false, e.message)
    }
  }
}

function audit() {
  const tool = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    'e2e.mjs'
  )
  const out = execFileSync(
    process.execPath,
    [tool, 'admin', 'audit', process.env.E2E_SINCE],
    { encoding: 'utf8' }
  )
  return out
    .split('\n')
    .filter((l) => l.startsWith('audit=LRA|'))
    .map((l) => {
      const [, ts, kind, event, resource, holder] = l
        .slice('audit='.length)
        .split('|')
      return { ts: Number(ts), kind, event, resource, holder }
    })
}

function checkAudit() {
  const events = audit()
  const byResource = new Map()
  for (const e of events) {
    if (!byResource.has(e.resource)) byResource.set(e.resource, [])
    byResource.get(e.resource).push(e)
  }

  // Never held twice: per resource, ACQUIRED and RELEASED alternate.
  const overlaps = []
  for (const [resource, list] of byResource) {
    let holder
    for (const e of list) {
      if (e.event === 'ACQUIRED') {
        if (holder)
          overlaps.push(
            `${resource}: ${e.holder} acquired while ${holder} held it`
          )
        holder = e.holder
      } else if (e.event === 'RELEASED') {
        if (holder && holder !== e.holder)
          overlaps.push(
            `${resource}: ${e.holder} released while ${holder} held it`
          )
        holder = undefined
      }
    }
  }
  record(
    'audit: no resource held twice at once',
    overlaps.length === 0,
    overlaps.join('; ') ||
      `${events.length} events on ${byResource.size} resources`
  )

  const acquired = (resource) =>
    (byResource.get(resource) ?? []).filter((e) => e.event === 'ACQUIRED')
  const shared = acquired('e2e-shared-1')
  record(
    'E06: four jobs each got e2e-shared-1',
    shared.length === 4 && new Set(shared.map((e) => e.holder)).size === 4,
    `${shared.length} acquisitions`
  )

  const order = acquired('e2e-shared-2').map((e) => e.holder)
  const high = process.env.E06P_HIGH
  const low = process.env.E06P_LOW
  record(
    'E06p: priority 10 served before priority 0',
    high &&
      low &&
      order.indexOf(high) > 0 &&
      order.indexOf(high) < order.indexOf(low),
    `order ${order.join(' -> ')}`
  )

  const kinds = (resource) =>
    (byResource.get(resource) ?? [])
      .map((e) => `${e.kind} ${e.event}`)
      .join(', ')
  record(
    'E07: Actions waited for the Jenkins pipeline',
    kinds('e2e-interop-1') ===
      'LOCAL ACQUIRED, LOCAL RELEASED, REMOTE ACQUIRED, REMOTE RELEASED',
    kinds('e2e-interop-1')
  )
  record(
    'E07: the Jenkins pipeline waited for Actions',
    kinds('e2e-interop-2') ===
      'REMOTE ACQUIRED, REMOTE RELEASED, LOCAL ACQUIRED, LOCAL RELEASED',
    kinds('e2e-interop-2')
  )
  if (UPDATE) {
    // E21's resource is disabled when released: the skip-if-locked request
    // in verify-failures must not get it.
    for (const [resource, what] of [
      ['e2e-update-2', 'E21: held once, then given to no one while disabled'],
      ['e2e-update-1', 'E22: held once (the update leaves the lock alone)']
    ]) {
      const k = kinds(resource)
      record(what, k === 'REMOTE ACQUIRED, REMOTE RELEASED', k)
    }
  }
  for (const os of OSES) {
    const k = kinds(`e2e-basic-${os}`)
    record(
      `E01 (${os}): acquired and released exactly once`,
      k === 'REMOTE ACQUIRED, REMOTE RELEASED',
      k
    )
  }
}

try {
  await checkJobs()
} catch (e) {
  record('jobs and logs', false, e.message)
}
try {
  checkAudit()
} catch (e) {
  record('audit trail', false, e.message)
}

const failed = results.filter((r) => !r.ok)
const escape = (s) => String(s).replace(/\|/g, '\\|')
const table = [
  `## E2E judge (lockable-resources ${process.env.E2E_VERSION ?? '?'})`,
  '',
  `${results.length - failed.length} of ${results.length} checks passed.`,
  '',
  '| | Check | Detail |',
  '| --- | --- | --- |',
  ...results.map(
    (r) => `| ${r.ok ? '✅' : '❌'} | ${escape(r.what)} | ${escape(r.detail)} |`
  )
].join('\n')
console.log(table)
if (process.env.GITHUB_STEP_SUMMARY)
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, table + '\n')
process.exit(failed.length > 0 ? 1 : 0)
