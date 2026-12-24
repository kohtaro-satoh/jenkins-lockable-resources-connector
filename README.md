# jenkins-lockable-resources-connector

English | [日本語](README.ja.md)

_This is a machine-translated English version of [README.ja.md](README.ja.md). If there is ever any discrepancy, the Japanese version takes precedence._

This action provides a mechanism to exclusively use network-managed resources—such as lab instruments or physical devices that cannot be used concurrently, or licenses with a cap on concurrent usage (referred to as **resources** below)—across GitHub Actions jobs and Jenkins Pipelines (referred to as **locks** below).

Resources you want to lock must be defined and managed in the [lockable-resources plugin](https://plugins.jenkins.io/lockable-resources/) on a Jenkins controller.

Lock acquire requests from this action are sent to the Remote Server feature of Jenkins [lockable-resources](https://plugins.jenkins.io/lockable-resources/) and are processed on equal footing (queuing and resource allocation) under the same rules (`label`, `priority`, `quantity`) as Jenkins Pipeline `lock` steps.

## Prerequisites

- A Jenkins controller (the server that manages resources and accepts REST requests from this action)
  - `lockable-resources` plugin **1560.va_b_cd589f23eb_** or later (`1588+` if you use `group`, `1642+` if you use `/update` to update resource state)
- A runner that can reach Jenkins over the network (a self-hosted runner may be needed if your Jenkins instance is on an internal network)

### Jenkins setup

See [On the server (the controller that owns the resource)](https://plugins.jenkins.io/lockable-resources/#plugin-content-on-the-server-the-controller-that-owns-the-resource) in the [lockable-resources-plugin README](https://plugins.jenkins.io/lockable-resources/).

1. Enable the remote API and set an **Expose label**. Apply that label to any resources you want to lock from GitHub Actions.
2. Create a dedicated user and grant it only **Overall/Read** and **Lockable Resources/RemoteUse** permissions. If you use `/update`, grant the additional permissions required for the changes you make (e.g., **Lockable Resources/Disable** to disable resources; see [Update the state of locked resources (`/update`)](#update-the-state-of-locked-resources-update)).
3. Generate an **API token** for that user and use it for authentication in this action. Passwords will not work (they are rejected by CSRF crumb checks).

## Usage

### Basic example (acquire, use, release)

```yaml
jobs:
  flash:
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      # Acquire a lock matching the specified criteria (blocks until acquired)
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30

      # Use the acquired resource ("0" is a 0-based index up to quantity - 1)
      - run: ./flash.sh "$PLC0"

      # At the end of the job, this action's post step releases the lock automatically
```

Storing the resource server (Jenkins controller) URL and username in GitHub organization or repository **Variables** and passing them via environment variables avoids hardcoding target details in every workflow file.

`token` is read only from the `token` input parameter. Do not put it in job-level `env:` so that other steps (including other actions) cannot read it.

### When locks are released

This action automatically releases locks in a post step at the end of the job—whether the job succeeds, fails, or is cancelled. This matches how Jenkins Pipeline `lock()` releases resources at the end of its block.

| What happened in the job                                                                                                  | State of locked resources                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The job finished (succeeded, failed, or cancelled)                                                                        | Automatically released by the post step at the end of the job                                                                                                 |
| No response or an error was returned from Jenkins for the release request (e.g., connection dropped before the job ended) | **May not have been released.** Heartbeats also stop, so Jenkins transitions the resource to **`STALE` (unknown state)** after roughly 60 seconds (see below) |

While holding a lock, this action sends a heartbeat to Jenkins every 10 seconds. If heartbeats stop for 60 seconds, Jenkins marks the resource as **`STALE` (unknown state)**. Once marked `STALE`, a resource is not automatically released and is quarantined so it will not be allocated to other jobs.

- If heartbeats only dropped due to a transient network issue, a subsequent release request will still release the `STALE` resource normally. Because only the lock holder knows the `lock-id`, Jenkins accepts it as a valid release request.
- If the job ends without a release request ever reaching Jenkins (e.g., the runner disappeared or connectivity did not recover), the resource stays quarantined as `STALE`.
  - It will not return to **`FREE`** until an administrator inspects the physical resource (recovering it if necessary) and manually releases it from the Jenkins UI.
- If a release request gets no response or returns an error, this action only logs a warning and writes to the job summary—it does not fail the step or job (since the workflow itself cannot resolve it).

If the job fails or is cancelled while waiting for a lock (requests are queued until resources are allocated), the acquire request is withdrawn.

To release a lock before the job ends, see [Keep lock durations short](#keep-lock-durations-short).

### Non-blocking try-style execution (`skip-if-locked`)

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: lock
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    resource: printer
    skip-if-locked: true
- if: steps.lock.outputs.acquired == 'true'
  run: ./print.sh
```

With `skip-if-locked: true`, the step exits successfully right away without waiting if another job or Pipeline holds the lock. Check the `acquired` output parameter to see whether the lock was acquired. If nothing was acquired, the post step does not send a release request.

### Locking multiple resources

You can lock multiple resources by calling this action in separate steps, one per resource. Each resource is identified by its step `id`, and all of them are released by the post step at the end of the job.

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: board
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    label: board
    quantity: 1
    variable: BOARD
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: license
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    resource: compiler-license
- run: ./build-and-flash.sh "$BOARD0"
```

You can also acquire multiple resources in a single acquire step using the `extra` input parameter. With separate steps, the first resource stays locked while the second is awaited, so if another job or Jenkins Pipeline acquires the same resources in the opposite order, both can end up waiting on each other indefinitely (a deadlock). `extra` acquires all of them at once, when every one is available, which avoids this.

### Keep lock durations short

Resources are shared with other jobs and Jenkins Pipelines. While a lock is held, all subsequent requests wait in the queue—so locking only the minimal section that truly needs the resource is the key to keeping the overall system efficient.

- **Move work that doesn't need the resource to separate jobs**: Run builds, unit tests, and packaging in an earlier job (`build:`, which `flash:` depends on below) and pass artifacts along. Put reporting and notifications in a later job or after releasing the resource.
- **Acquire locks as late as possible**: Place `checkout`, tool setup, and artifact downloads before the acquire step.
- **Release as soon as you're done**: Adding a `/release` step right after the last step that uses the resource shortens wait times for other jobs.

```yaml
jobs:
  # Run prerequisite work that doesn't need the resource in a separate job
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - run: make firmware
      - uses: actions/upload-artifact@v7
        with:
          name: firmware
          path: out/firmware.bin

  flash:
    needs: build
    runs-on: [self-hosted, lab]
    env:
      LOCKABLE_RESOURCES_SERVER_URL: ${{ vars.LOCKABLE_RESOURCES_SERVER_URL }}
      LOCKABLE_RESOURCES_USERNAME: ${{ vars.LOCKABLE_RESOURCES_USERNAME }}
    steps:
      - uses: actions/checkout@v7 # Before acquire
      - uses: actions/download-artifact@v8
        with:
          name: firmware

      # Acquire the lock only when the resource is actually needed
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
        id: lock
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30
      - run: ./flash.sh "$PLC0" firmware.bin
      - run: ./test-on-device.sh "$PLC0"

      # (The post step would release it automatically anyway, but...)
      # Releasing it immediately when done is recommended
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      # Run follow-up work that doesn't need the resource after releasing it
      - uses: actions/upload-artifact@v7
        with:
          name: device-logs
          path: logs/
```

#### Explicit release step (`/release`)

Once you finish using a resource inside a job, explicitly releasing it with a `/release` step is recommended.

- Use the same version for both the acquire step and the `/release` step (e.g., `@v1` for both). `/release` reads the state left on the runner by the acquire step.
- Pass the acquire step's `lock-id` output parameter (`steps.lock.outputs.lock-id` in the example above) to `lock-id`. Do not use the resource after `/release` succeeds.
- If the `/release` request gets no response or returns an error, the post step at the end of the job attempts an automatic release again.
- When locking multiple resources in separate steps, release each one individually with its own `lock-id`.
- When `skip-if-locked` fails to acquire a lock, its `lock-id` is not associated with any resource, so passing it to `/release` is a no-op that succeeds without error.

### Update the state of locked resources (`/update`)

The `/update` step updates the state of a locked resource using the same parameters as Jenkins Pipeline `updateLock`. A typical use case is disabling a resource that turns out to be faulty before releasing it, so it isn't handed off to the next job or Pipeline.

```yaml
- uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
  id: lock
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    label: plc
    quantity: 1
    variable: PLC
- run: ./test-on-device.sh "$PLC0"

# Use /update with disabled-cause to disable a device that became unstable after a test failure
# (Runs before the post step releases the lock)
- if: failure()
  uses: kohtaro-satoh/jenkins-lockable-resources-connector/update@v1
  with:
    token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
    lock-id: ${{ steps.lock.outputs.lock-id }}
    resource: ${{ env.PLC0 }}
    disabled-cause: Tests failed in ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}
```

- You can only update resources currently locked under that `lock-id`. Specifying an unacquired resource fails, and no new resource is created.
- `/update` is only valid before `/release`. An update request sent after release fails. Because `if: failure()` runs before the post step, the example above disables the resource (sends `/update`) before the automatic end-of-job release.
- A disabled resource stays disabled after release and will not be allocated to subsequent requests (including those already queued). It remains disabled until someone clicks **Enable** on the Jenkins _Lockable Resources_ page, displaying `[remote: <client-id>] <disabled-cause>` as the reason.
- Jenkins validates permissions according to the operation requested via `/update`. If permissions are insufficient, nothing is changed and the step fails.

  | Operation        | Parameter                                     | Required permissions        |
  | ---------------- | --------------------------------------------- | --------------------------- |
  | Disable / Enable | `disabled-cause` / `enable`                   | `RemoteUse` + `Disable`     |
  | Update note      | `set-note`                                    | `RemoteUse` + `Reserve` *   |
  | Label operations | `set-labels` / `add-labels` / `remove-labels` | `RemoteUse` + `Configure` * |

  **\* `Reserve` and `Configure` are powerful permissions. Carefully consider the necessity and security requirements before granting them.**

- If the update request returns an error response, the step fails (matching Jenkins Pipeline `updateLock`). On no response or transient errors, it retries for up to ~60 seconds, just like release requests.
- The `jenkins-lockable-resources-connector` action does not validate parameter combinations or permissions itself—it forwards requests directly to Jenkins. Jenkins performs the checks and returns the same messages as Jenkins Pipeline `updateLock`.

## Input parameters

Defaults and allowed choices reflect `lockable-resources` **1642.vd7a_eb_a_8c8a_53**. Choice values are case-insensitive (e.g., `RANDOM`, `random`, and `Random` all work).

### Acquire lock (`jenkins-lockable-resources-connector` root action)

<table>
  <thead>
    <tr>
      <th>Category</th>
      <th>Parameter</th>
      <th>Required</th>
      <th>Default</th>
      <th>Description</th>
    </tr>
  </thead>
  <tbody>
    <!-- Connection (3 rows) -->
    <tr>
      <th rowspan="3" align="left">Connection</th>
      <td><code>server-url</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_SERVER_URL</code></td>
      <td>Root URL of the Jenkins instance, including any context path (e.g., <code>https://ci.example.com/jenkins</code>)</td>
    </tr>
    <tr>
      <td><code>username</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_USERNAME</code></td>
      <td>Jenkins user with <strong>Overall/Read</strong> and <strong>Lockable Resources/RemoteUse</strong> permissions</td>
    </tr>
    <tr>
      <td><code>token</code></td>
      <td align="center">Yes</td>
      <td>-</td>
      <td>API token for that user (passwords are not supported). Pass it from <code>secrets</code>; not read from environment variables</td>
    </tr>
    <!-- Target (6 rows) -->
    <tr>
      <th rowspan="6" align="left">Target</th>
      <td><code>resource</code> (*1)</td>
      <td rowspan="2" align="center">One of<br/>these</td>
      <td>-</td>
      <td>Unique name of the resource, specified directly from the names registered on the Jenkins <em>Lockable Resources</em> page. Unlike Jenkins Pipeline <code>lock</code>, missing resources (ephemeral resources) are not created. Mutually exclusive with <code>label</code></td>
    </tr>
    <tr>
      <td><code>label</code> (*1)</td>
      <td>-</td>
      <td>Label assigned to resources. Label expressions such as <code>gpu &amp;&amp; linux</code> or <code>board-a || board-b</code> are also supported. Mutually exclusive with <code>resource</code></td>
    </tr>
    <tr>
      <td><code>group</code> (*1)</td>
      <td align="center">-</td>
      <td><code>common</code> (*2)</td>
      <td>Resource group where resources are registered. <code>resource</code> and <code>label</code> are matched from resources belonging to this group.<br/>(<code>group</code> is supported in <code>lockable-resources</code> 1588+)</td>
    </tr>
    <tr>
      <td><code>quantity</code></td>
      <td align="center">-</td>
      <td><code>0</code></td>
      <td>Number of resources to acquire from those matching <code>label</code>, <code>group</code>, or their combination. <code>0</code> acquires <strong>all</strong> matching resources and waits until every one is free. Specify <code>1</code> to acquire just one candidate</td>
    </tr>
    <tr>
      <td><code>extra</code> (*1)</td>
      <td align="center">-</td>
      <td>-</td>
      <td>Defines a combined set of resources across multiple conditions and adds it to your <code>resource</code> or <code>label</code> lock request. Waits until all requested resources are available. Specify the resource set as a YAML or JSON list, where each entry can include <code>resource</code> or <code>label</code>, plus <code>quantity</code> and <code>group</code> as needed. See (*3) for an example</td>
    </tr>
    <tr>
      <td><code>resource-select-strategy</code></td>
      <td align="center">-</td>
      <td><code>SEQUENTIAL</code></td>
      <td>Selection order when more resources are free than needed. <code>SEQUENTIAL</code>: order in the Jenkins list; <code>RANDOM</code>: random</td>
    </tr>
    <!-- Queue behavior (5 rows) -->
    <tr>
      <th rowspan="5" align="left">Queue behavior</th>
      <td><code>priority</code></td>
      <td align="center">-</td>
      <td><code>0</code></td>
      <td>Priority among requests waiting for the same resource. Higher numbers go first (ties are broken by arrival order). Negative values come after the default <code>0</code>. Mutually exclusive with <code>inverse-precedence</code></td>
    </tr>
    <tr>
      <td><code>inverse-precedence</code></td>
      <td align="center">-</td>
      <td><code>false</code></td>
      <td>If <code>true</code>, cuts ahead in line. Requests with <code>true</code> are served before others, and among <code>true</code> requests, newer ones go first. Mutually exclusive with <code>priority</code></td>
    </tr>
    <tr>
      <td><code>skip-if-locked</code></td>
      <td align="center">-</td>
      <td><code>false</code></td>
      <td>If <code>true</code>, does not wait. If resources cannot be acquired immediately, nothing is acquired, <code>acquired</code> is set to <code>false</code>, and the step succeeds. Check <code>if: steps.&lt;id&gt;.outputs.acquired == 'true'</code> in downstream steps</td>
    </tr>
    <tr>
      <td><code>timeout-for-allocate-resource</code></td>
      <td align="center">-</td>
      <td><code>0</code></td>
      <td>Gives up and fails with <code>LOCK_WAIT_TIMEOUT</code> if resources aren't acquired within this duration (unit: <code>timeout-unit</code>). <code>0</code> waits indefinitely</td>
    </tr>
    <tr>
      <td><code>timeout-unit</code></td>
      <td align="center">-</td>
      <td><code>MINUTES</code></td>
      <td>Unit for <code>timeout-for-allocate-resource</code>: <code>SECONDS</code>, <code>MINUTES</code>, <code>HOURS</code>. Other Java <code>TimeUnit</code> names (e.g., <code>DAYS</code>, <code>MILLISECONDS</code>) also work, though only these three are documented by the plugin</td>
    </tr>
    <!-- While locked (3 rows) -->
    <tr>
      <th rowspan="3" align="left">While locked</th>
      <td><code>variable</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>Environment variable name exposed to later steps. Receives a comma-separated list of acquired resource names, while <code>&lt;variable&gt;0</code>, <code>&lt;variable&gt;1</code>, etc. hold each resource's name and properties (<a href="#output-parameters-and-environment-variables">Output parameters and environment variables</a>). Cannot start with <code>GITHUB_</code> or <code>RUNNER_</code></td>
    </tr>
    <tr>
      <td><code>reason</code></td>
      <td align="center">-</td>
      <td><code>&lt;workflow&gt; #&lt;run&gt; (&lt;job&gt;) &lt;run URL&gt;</code></td>
      <td>Reason displayed on the Jenkins <em>Lockable Resources</em> page while locked</td>
    </tr>
    <tr>
      <td><code>client-id</code></td>
      <td align="center">-</td>
      <td><code>github-actions:&lt;owner&gt;/&lt;repo&gt;</code></td>
      <td>Client identifier displayed next to locked resources on the Jenkins page</td>
    </tr>
  </tbody>
</table>

- (*1) Always apply the **Expose label** to any resource you request to lock via `jenkins-lockable-resources-connector`.
- (*2) Starting with `lockable-resources` 1588, every resource belongs to a group; resources without an explicit group implicitly belong to the default `common` group. When `resource` or `label` is specified and `group` is omitted, `common` is implicitly selected.
- (*3) Example of combining `resource` and `label` in `extra` (requests 4 resources in total at the same time: `THERMO-HI`, `LICENSE-AP`, and 2 resources with label `TESTDEV-TCS`):
  ```yaml
  resource: THERMO-HI
  extra: |
    - resource: LICENSE-AP
    - label: TESTDEV-TCS
      quantity: 2
  ```
  _Note: Because `resource` and `label` inside `extra` are specified in separate list items, they do not count as a prohibited combination._

_Jenkins Pipeline `lock` arguments other than the above (`serverId`, `shareId`, `candidates` added in 1610, `onReleaseDelay`/`onCancelDelay` added in 1611, and `access` added in 1641) are not supported._

This action only validates types and formats. Whether parameter combinations are valid (such as combining `resource` with `label`, or `priority` with `inverse-precedence`) is decided by Jenkins, which returns the same messages as Jenkins Pipeline `lock`.

### Release resource (`jenkins-lockable-resources-connector/release`)

The input parameters for the `/release` step are `lock-id` along with the same `server-url`, `username`, and `token`.

### Update resource (`jenkins-lockable-resources-connector/update`)

<table>
  <thead>
    <tr>
      <th>Category</th>
      <th>Parameter</th>
      <th>Required</th>
      <th>Default</th>
      <th>Description</th>
    </tr>
  </thead>
  <tbody>
    <!-- Connection (3 rows) -->
    <tr>
      <th rowspan="3" align="left">Connection</th>
      <td><code>server-url</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_SERVER_URL</code></td>
      <td>Same as the acquire step</td>
    </tr>
    <tr>
      <td><code>username</code></td>
      <td align="center">-</td>
      <td><code>$LOCKABLE_RESOURCES_USERNAME</code></td>
      <td>Same as the acquire step.<br/>Additional permissions are required depending on the operations below (see the <b>operation-to-permission table</b> in <a href="#update-the-state-of-locked-resources-update">Update the state of locked resources (<code>/update</code>)</a>).</td>
    </tr>
    <tr>
      <td><code>token</code></td>
      <td align="center">Yes</td>
      <td>-</td>
      <td>Same as the acquire step</td>
    </tr>
    <!-- Target (2 rows) -->
    <tr>
      <th rowspan="2" align="left">Target</th>
      <td><code>lock-id</code></td>
      <td align="center">Yes</td>
      <td>-</td>
      <td>The <code>lock-id</code> output parameter from the acquire step</td>
    </tr>
    <tr>
      <td><code>resource</code></td>
      <td align="center">Yes</td>
      <td>-</td>
      <td>Name of the resource to update. Must be currently locked under that <code>lock-id</code></td>
    </tr>
    <!-- State (2 rows) -->
    <tr>
      <th rowspan="2" align="left">State</th>
      <td><code>disabled-cause</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>Always provide a reason when disabling a resource. Leaving it empty is a no-op</td>
    </tr>
    <tr>
      <td><code>enable</code></td>
      <td align="center">-</td>
      <td><code>false</code></td>
      <td><code>true</code>: enables the resource. Mutually exclusive with <code>disabled-cause</code></td>
    </tr>
    <!-- Labels (3 rows) -->
    <tr>
      <th rowspan="3" align="left">Labels</th>
      <td><code>set-labels</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>Replaces labels (space-separated for multiple labels). Mutually exclusive with <code>add-labels</code> / <code>remove-labels</code></td>
    </tr>
    <tr>
      <td><code>add-labels</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>Adds labels (space-separated for multiple labels)</td>
    </tr>
    <tr>
      <td><code>remove-labels</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>Removes labels (space-separated for multiple labels)</td>
    </tr>
    <!-- Note (1 row) -->
    <tr>
      <th align="left">Note</th>
      <td><code>set-note</code></td>
      <td align="center">-</td>
      <td>-</td>
      <td>Replaces the resource's note</td>
    </tr>
  </tbody>
</table>

_Enable/disable behavior differs from Jenkins Pipeline `updateLock`. While `updateLock` re-enables a disabled resource when passed `disabledCause: ''`, leaving `disabled-cause` empty in `jenkins-lockable-resources-connector/update` is a no-op—use `enable: true` to re-enable a resource. In addition, there is no input equivalent to `serverId` (the target Jenkins server is specified via `server-url`)._

## Output parameters and environment variables

| Output parameter | Description                                  |
| ---------------- | -------------------------------------------- |
| `lock-id`        | Lock ID issued by the server                 |
| `state`          | `ACQUIRED` or `SKIPPED`                      |
| `acquired`       | `true` / `false`                             |
| `resources`      | JSON array of acquired resource names        |
| `env-vars`       | JSON of `lockEnvVars` returned by the server |

With `variable: PLC`, subsequent steps receive `PLC`, `PLC0`, `PLC0_<property>`, `PLC_<property>` (properties of the first resource), and so on as environment variables—matching Jenkins Pipeline `lock`.

This action itself does not print property values, but the runner displays variables written to `GITHUB_ENV` (with their values) in the step headings of subsequent steps. They are not masked, so do not put secrets in resource properties.

## Limitations

- Locks are scoped to a single job (one entry under `jobs:`).
  - Locks are automatically released at the end of the job at the latest (regardless of success, failure, or cancellation).
  - Group consecutive steps that use the resource into a single job and keep unrelated work outside it ([Keep lock durations short](#keep-lock-durations-short)).
- As noted above, some Jenkins Pipeline `lock` arguments are not supported.

## Troubleshooting

| Symptom                                                         | Common causes                                                                                                                                                                   |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401                                                        | Wrong username or `token`, or using a password instead of an API token                                                                                                          |
| HTTP 403                                                        | Missing **Overall/Read** or **Lockable Resources/RemoteUse** permission, or the remote API is disabled                                                                          |
| HTTP 404 `UNKNOWN_RESOURCE` / `UNKNOWN_LABEL` / `UNKNOWN_GROUP` | Resource, label, or group does not exist, or the matching resources lack an expose label                                                                                        |
| HTTP 404 without an error code                                  | Incorrect `server-url` (check context paths such as `/jenkins`), or an outdated plugin                                                                                          |
| `"The server redirected"`                                       | `server-url` is not the final URL (e.g., `http://` redirects to `https://`)                                                                                                     |
| `LOCK_WAIT_TIMEOUT`                                             | `timeout-for-allocate-resource` expired before a resource became free                                                                                                           |
| `"not accepting new acquire requests"` (503)                    | Server has paused new acquire requests (e.g., for maintenance); waits until it resumes or times out                                                                             |
| Warning `"answered LOCK_STALE to a heartbeat"`                  | Heartbeats did not reach the server for 60+ seconds (e.g., transient network issue); a subsequent release request will still release the lock normally if it reaches the server |
| Warning `"Could not release lock ..."`                          | Release request got no response or returned an error; if still held, the resource stays `STALE` until an administrator inspects and releases it manually (see above)            |
| Empty `token`                                                   | Secrets are not passed to workflows triggered from forked pull requests                                                                                                         |
| HTTP 403 `MISSING_PERMISSION` on `/update`                      | Missing the permission required for the change (e.g., Disable to disable a resource); the missing permission is shown in the message                                            |
| HTTP 404 `RESOURCE_NOT_HELD` on `/update`                       | Specified a resource not locked under that `lock-id`                                                                                                                            |
| HTTP 410 on `/update`                                           | Called `/update` after `/release` (place `/update` before `/release`)                                                                                                           |
| `"The server does not support updates"`                         | `lockable-resources` on Jenkins is too old and does not support `/update`                                                                                                       |

## Security

- `token` is masked in logs, never written to disk, and passed to the heartbeat process via environment variables rather than command-line arguments.
- `http://` URLs work, but trigger a warning because Basic auth sends the token in plain text.
- Redirects are not followed, so credentials are never sent to another URL.
- Use `NODE_EXTRA_CA_CERTS` for self-signed certificates. There is no option to disable certificate verification.
- Examples use `@v1`, though GitHub recommends pinning third-party actions to a commit SHA (e.g., `@<commit-sha> # v1.1.0`). Dependabot supports updating that format as well.

## How it works

The acquire step enqueues a request in Jenkins and polls every 3 seconds until acquired. Once acquired, it starts a background heartbeat process (10-second interval), writes environment variables, and exits.

The `/release` step sends a release request (retrying for up to ~60 seconds while keeping heartbeats alive on no response or transient errors) and stops the heartbeat process.

At the end of the job, the post step automatically releases any still-locked resources regardless of outcome. It also withdraws any queued acquire requests that have not been acquired yet.

Mapping to the REST API (under `<server-url>/lockable-resources/remote/v1`):

| Operation          | REST API                                                          |
| ------------------ | ----------------------------------------------------------------- |
| Acquire lock       | `POST /acquire/` (polls `GET /acquire/{lock-id}/` until acquired) |
| Heartbeat          | `POST /lease/{lock-id}/heartbeat`                                 |
| Release / Withdraw | `POST /lease/{lock-id}/release`                                   |
| Update state       | `POST /lease/{lock-id}/update`                                    |

- [docs/design.md](docs/design.md): Design decisions and rationale
- [docs/testing.md](docs/testing.md): Unit, integration, runner behavior, and E2E tests and results
- [CHANGELOG.md](CHANGELOG.md) (English)

## Development

```sh
npm ci
npm run lint && npm run typecheck
npm test                 # Unit tests
npm run package          # Bundle dist/ (commit this)
npm run test:integration # Run main -> daemon -> update / release -> post against a mock server
```

E2E tests require a dedicated Jenkins instance. See [e2e/server/README.md](e2e/server/README.md).

## License

[MIT](LICENSE). The `dist/` bundle includes third-party packages (all under the MIT License), with copyright notices and license texts in [dist/licenses.txt](dist/licenses.txt). This file is regenerated by `npm run package`. Builds fail if any package outside the allowed licenses (MIT, ISC, BSD, Apache-2.0) is introduced.
