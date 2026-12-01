# jenkins-lockable-resources-connector

English | [日本語](README.ja.md)

_This is the English translation of [README.ja.md](README.ja.md). If there is ever any discrepancy, the Japanese version takes precedence._

This action lets GitHub Actions jobs acquire exclusive locks on network-managed resources—such as lab instruments or electronic devices that cannot handle concurrent access, or licenses with a cap on concurrent usage—shared with other jobs using this action and with Jenkins Pipelines.

Resources you want to lock must be defined and managed in the [lockable-resources plugin](https://plugins.jenkins.io/lockable-resources/) on a Jenkins controller.

Acquire requests from this action are sent to the Remote Server feature of Jenkins [lockable-resources](https://plugins.jenkins.io/lockable-resources/), enter the **same queue** as Jenkins Pipeline `lock()` steps, and acquire resources under the same rules (`label`, `priority`, `quantity`).

## Prerequisites

- A Jenkins controller that manages the resources and handles acquire and release requests (REST) from this action.
  - Requires `lockable-resources` **1560.va_b_cd589f23eb_** or later (`1588+` if you use the `group` input parameter).
- A runner that can reach Jenkins over the network (a self-hosted runner may be needed if your Jenkins instance is on an internal network).

### Jenkins setup

See [On the server (the controller that owns the resource)](https://plugins.jenkins.io/lockable-resources/#plugin-content-on-the-server-the-controller-that-owns-the-resource) in the [lockable-resources-plugin README](https://plugins.jenkins.io/lockable-resources/).

1. Enable the remote API and set an **expose label**. Apply that label to any resources you want GitHub Actions jobs to be able to lock.
2. Create a dedicated user with only **Overall/Read** and **Lockable Resources/RemoteUse** permissions.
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
      # Send an acquire request with your rules (blocks until acquired)
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          label: plc
          quantity: 1
          variable: PLC
          timeout-for-allocate-resource: 30

      # Use the acquired resource ("0" is a 0-based index, up to `quantity`)
      - run: ./flash.sh "$PLC0"

      # At the end of the job, this action's post step releases the resource
```

Putting the resource server (Jenkins controller) URL and username in GitHub organization or repository **Variables** and reading them via environment variables keeps target host details out of individual workflow files.

`token` is read only from the `token` input parameter. Do not put it in job-level `env:` so other steps (including other actions) cannot read it.

### When acquired resources are released

This action implicitly releases any locked resources in a post step at the end of the job, whether the job succeeds, fails, or is cancelled. That matches how a Jenkins Pipeline `lock()` block releases resources at the end of the block regardless of outcome.

| What happened in the job                                                                                                                        | Locked resources                                                                                                                                                                |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The job finished (succeeded, failed, or cancelled)                                                                                              | Released by this action's post step at the end of the job                                                                                                                       |
| The release request got no response or an error response from Jenkins (e.g., connection between runner and server dropped before the job ended) | **May not have been released.** Heartbeats also stop, so if it was not released, Jenkins marks the resource as **state unknown** (`STALE`) after roughly 60 seconds (see below) |

While resources are locked, this action sends a heartbeat to Jenkins every 10 seconds. If heartbeats stop for 60 seconds, Jenkins marks the resource as **state unknown** (`STALE`). Resources marked **state unknown** are not released automatically and will not be allocated to subsequent acquire requests.

- If heartbeats only dropped due to a transient network hiccup, a subsequent release request will still release the locked resources normally. Because only the client that acquired the lock knows the lock ID, Jenkins accepts that release request as valid.
- Just like heartbeats, if a release request never reaches Jenkins before the job ends (e.g., the runner disappeared or connectivity did not recover), the locked resources remain **state unknown**.
  - Jenkins will not return the resources to **`FREE`** until an administrator inspects the physical/actual resource (performing hardware recovery if needed) and releases it in the Jenkins UI.
- When a release request gets no response or returns an error, this action only logs a warning and writes a note to the job summary—it does not fail the step or job, since there is nothing the workflow itself can do about it.

If a job fails or is cancelled while an acquire request is still waiting in the Jenkins queue, this action withdraws the acquire request.

To release resources before the job ends, see [Keep lock windows short (from acquiring resources to releasing them)](#keep-lock-windows-short-from-acquiring-resources-to-releasing-them).

### Non-blocking try-style acquire (`skip-if-locked`)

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

With `skip-if-locked: true`, the step does not block waiting for resources locked by another job or a Jenkins Pipeline. If it cannot acquire them right away, it gives up on the acquire request and exits with success. You can check whether resources were acquired via the `acquired` output parameter. If a job did not acquire any resources, its post step sends no release request.

### Multiple acquire requests

You can call this action in separate steps to acquire multiple sets of resources, distinguishing them by each step's `id`. All of them are released by the post step at the end of the job.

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

You can also acquire multiple resources in a single acquire request using the `extra` input parameter.

### Keep lock windows short (from acquiring resources to releasing them)

Resources are shared with other jobs and Jenkins Pipelines. While one job locks and uses a resource, requests for it from other jobs or Jenkins Pipelines wait in the Jenkins queue. Workflows using shared resources should lock them only for the minimal stretch of work that actually needs them, keeping the lock duration as short as practical. That makes for a healthier, more efficient setup overall.

- **Move unrelated work into separate jobs.** Run builds, unit tests, and packaging in an earlier job (`needs:`) and pass artifacts along. Put reporting, uploading, and notifications in a later job or after the release step.
- **Acquire as late as practical.** Put checkout, tool setup, and artifact downloads before the acquire step.
- **Release early.** Calling the release step (`/release`) right after the last step that uses the resource frees it for other jobs and Jenkins Pipelines during any remaining steps.

```yaml
jobs:
  # Do work that does not need the resource before acquiring it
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

      # Acquire once we actually need the resource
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

      # (The flash job's post step would release it at the end anyway,
      #  but releasing as soon as you're done is recommended)
      - uses: kohtaro-satoh/jenkins-lockable-resources-connector/release@v1
        with:
          token: ${{ secrets.LOCKABLE_RESOURCES_TOKEN }}
          lock-id: ${{ steps.lock.outputs.lock-id }}

      # Run post-use steps that don't need the resource after releasing it
      - uses: actions/upload-artifact@v7
        with:
          name: device-logs
          path: logs/
```

#### Explicit release step (`/release`)

Once a job is done with a resource, releasing it explicitly right away is recommended so other jobs and Jenkins Pipelines don't wait longer than necessary.

- Use the same version for the acquire step and the release step (e.g., `@v1` for both); the release step reads what the acquire step left on the runner.
- Pass the `lock-id` output parameter from the acquire step to the release step. You cannot use the resource in steps after the release step.
- If the release request in the release step gets no response or an error response, the post step sends an implicit release request again at the end of the job.
- To release multiple sets of resources, release each one separately using the `lock-id` returned by its acquire step.
- When a `skip-if-locked` acquire step does not acquire resources, its `lock-id` has no associated resources, so passing it to the release step is a no-op and succeeds without error.

## Input parameters

Defaults and allowed choices of the input parameters reflect `lockable-resources` `1611.vd91dca_329d61`. Choice values are case-insensitive (for example, `RANDOM`, `random`, or `Random` all work).

| Input parameter                 | Default                               | Description                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Connection**                  |                                       |                                                                                                                                                                                                                                                                                                                                                               |
| `server-url`                    | `$LOCKABLE_RESOURCES_SERVER_URL`      | Root URL of the Jenkins instance, including any context path (e.g., `https://ci.example.com/jenkins`).                                                                                                                                                                                                                                                        |
| `username`                      | `$LOCKABLE_RESOURCES_USERNAME`        | Jenkins user with **Overall/Read** and **Lockable Resources/RemoteUse** permissions.                                                                                                                                                                                                                                                                          |
| `token`                         | (required)                            | API token for that user (passwords are not supported). Pass it from `secrets`; not read from environment variables.                                                                                                                                                                                                                                           |
| **What to acquire**             |                                       | Specify one of `resource`, `label`, or `group` (or put everything in `extra`).                                                                                                                                                                                                                                                                                |
| `resource`                      |                                       | Name of the resource to acquire, matching its name on the Jenkins _Lockable Resources_ page. It must exist and have an expose label. Unlike Jenkins Pipeline `lock()`, missing resources are not created. Mutually exclusive with `label`.                                                                                                                    |
| `label`                         |                                       | Select resources by label expression rather than name, such as `gpu && linux` or `board-a \|\| board-b`. Only resources with an expose label are eligible. Use `quantity` to set how many to acquire. Mutually exclusive with `resource`.                                                                                                                     |
| `quantity`                      | `0`                                   | How many matching resources to acquire under `label` (or `group`). `0` means **all** matching resources, so it waits until all of them are free. Use `1` to acquire one free resource from a pool.                                                                                                                                                            |
| `group`                         | `common`                              | Restrict selection to this resource group (`lockable-resources` 1588+). `resource` and `label` are matched within the group without expanding to other groups. Specifying `group` alone (without `resource` or `label`) targets the whole group, and `quantity` counts group members.                                                                         |
| `extra`                         |                                       | Additional resources to acquire together in the same acquire request—either all of them are acquired or none are. Provide a YAML (or JSON) list where each item has `resource` or `label`, plus `quantity` or `group` as needed (items without `group` inherit the main `group`). See example below.                                                          |
| `resource-select-strategy`      | `SEQUENTIAL`                          | Which free resources to pick when more match than needed. `SEQUENTIAL`: order in the Jenkins resource list. `RANDOM`: random order.                                                                                                                                                                                                                           |
| **Queue behavior**              |                                       |                                                                                                                                                                                                                                                                                                                                                               |
| `priority`                      | `0`                                   | Ordering among requests waiting for the same resources. Higher numbers go first; ties are broken in arrival order. Negative values come after the default `0`. Mutually exclusive with `inverse-precedence`.                                                                                                                                                  |
| `inverse-precedence`            | `false`                               | `true`: cuts ahead in line. Acquire requests with `true` go ahead of other requests, and among `true` requests, newer ones go first. Mutually exclusive with `priority`.                                                                                                                                                                                      |
| `skip-if-locked`                | `false`                               | `true`: does not wait. If resources cannot be acquired immediately, nothing is acquired, the `acquired` output parameter is set to `false`, and the step succeeds. Check `if: steps.<id>.outputs.acquired == 'true'` in downstream steps.                                                                                                                     |
| `timeout-for-allocate-resource` | `0`                                   | Give up and fail the step with `LOCK_WAIT_TIMEOUT` if resources aren't acquired within this duration (in `timeout-unit`). `0` waits indefinitely.                                                                                                                                                                                                             |
| `timeout-unit`                  | `MINUTES`                             | Unit for `timeout-for-allocate-resource`: `SECONDS`, `MINUTES`, `HOURS`. Other Java `TimeUnit` names (such as `DAYS` or `MILLISECONDS`) also work, though the plugin documentation only lists these three.                                                                                                                                                    |
| **While locked**                |                                       |                                                                                                                                                                                                                                                                                                                                                               |
| `variable`                      |                                       | Name of an environment variable exposed to later steps. It receives a comma-separated list of acquired resource names, while `<variable>0`, `<variable>1`, and so on receive each resource's name and properties (see [Output parameters and environment variables](#output-parameters-and-environment-variables)). Cannot start with `GITHUB_` or `RUNNER_`. |
| `reason`                        | `<workflow> #<run> (<job>) <run URL>` | Shown on the Jenkins _Lockable Resources_ page while locked so others can see why the resource is in use.                                                                                                                                                                                                                                                     |
| `client-id`                     | `github-actions:<owner>/<repo>`       | Shown next to locked resources on the Jenkins page to identify which client holds the lock.                                                                                                                                                                                                                                                                   |

Jenkins Pipeline `lock()` arguments other than the above—`serverId`, `shareId`, and the ones added in 1611 (`candidates`, `onReleaseDelay`, `onCancelDelay`)—are not supported.

The input parameters of the release step (`/release`) are `lock-id` and the same `server-url`, `username`, and `token`.

Input parameter validation in this action only checks types and formats. Whether a combination is valid (such as setting both `resource` and `label`, setting both `priority` and `inverse-precedence`, or passing invalid input parameters) is decided by Jenkins, which returns a response with the same messages as Jenkins Pipeline `lock()`.

Example of an acquire request combining `resource` and `label` in `extra` (acquires `resource4` plus two resources with label `gpu`):

```yaml
extra: |
  - resource: resource4
  - label: gpu
    quantity: 2
```

## Output parameters and environment variables

| Output parameter | Description                                          |
| ---------------- | ---------------------------------------------------- |
| `lock-id`        | Lock ID issued by the server for the acquire request |
| `state`          | `ACQUIRED` or `SKIPPED`                              |
| `acquired`       | `true` / `false`                                     |
| `resources`      | JSON array of acquired resource names                |
| `env-vars`       | JSON of `lockEnvVars` returned by the server         |

With `variable: PLC`, subsequent steps receive `PLC`, `PLC0`, `PLC0_<property>`, `PLC_<property>` (properties of the first resource), and so on as environment variables—matching a Jenkins Pipeline `lock()` block.

This action does not print property values itself, but the runner lists variables set via `GITHUB_ENV` (with their values) in step headings for subsequent steps. They are not masked, so do not put secrets in resource properties.

## Limitations

- Resource lock state is scoped to a single job (one entry under `jobs:`).
  - Locks are released at the end of the job at the latest, regardless of whether the job succeeds, fails, or is cancelled.
  - Keep steps that use the acquired resources in one job, and avoid packing work that does not need them into it ([Keep lock windows short (from acquiring resources to releasing them)](#keep-lock-windows-short-from-acquiring-resources-to-releasing-them)).
- As noted above, this action's input parameters do not cover some Jenkins Pipeline `lock()` arguments.

## Troubleshooting

| Symptom                                         | Common causes                                                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| HTTP 401                                        | Wrong username or `token`, or using a password instead of an API token                                                                                                    |
| HTTP 403                                        | User lacks **Overall/Read** or **Lockable Resources/RemoteUse**, or the remote API is disabled                                                                            |
| HTTP 404 (`UNKNOWN_RESOURCE` / `UNKNOWN_LABEL`) | Resource or label does not exist, or lacks an expose label                                                                                                                |
| HTTP 404 without an error code                  | Incorrect `server-url` (check context paths such as `/jenkins`), or an outdated plugin                                                                                    |
| `"The server redirected"`                       | `server-url` is not the final URL (e.g., `http://` redirecting to `https://`)                                                                                             |
| `LOCK_WAIT_TIMEOUT`                             | `timeout-for-allocate-resource` expired before resources became available                                                                                                 |
| `"not accepting new acquire requests"` (503)    | Server has paused new acquire requests for maintenance; this action waits until it resumes or times out                                                                   |
| Warning `"answered LOCK_STALE to a heartbeat"`  | Heartbeats did not reach the server for 60+ seconds (e.g., transient network issue); a later release request can still release the lock normally if it reaches the server |
| Warning `"Could not release lock ..."`          | Release request got no response or returned an error; if not released, the resource stays **state unknown** (`STALE`) until an admin checks and releases it (see above)   |
| Empty `token`                                   | Secrets are not passed to workflows triggered from forked pull requests                                                                                                   |

## Security

- `token` is masked in logs, never written to disk, and passed to the heartbeat process via environment variables rather than command-line arguments.
- `http://` URLs work, but trigger a warning because Basic auth sends the token in plain text.
- Redirects are not followed, so credentials are never sent to another URL.
- Set `NODE_EXTRA_CA_CERTS` for self-signed certificates; there is no option to disable certificate verification.
- The examples use `@v1`, but GitHub recommends pinning third-party actions to a commit SHA (e.g., `@<commit-sha> # v1.0.0`); Dependabot can update that form too.

## How it works

The acquire step enqueues an acquire request in Jenkins and polls every 3 seconds until acquired. Once acquired, it starts a background heartbeat process (every 10 seconds), writes out the environment variables, and exits. The release step sends a release request (retrying for up to ~60 seconds while keeping heartbeats going if there is no response or a transient error) and stops the heartbeat process. At the end of the job, the post step implicitly releases any still-locked resources regardless of job outcome, and also withdraws any queued acquire requests that have not been acquired yet.

Mapping between terms in this action and the REST API (under `<server-url>/lockable-resources/remote/v1`):

| Term in this action | REST API                                                                         |
| ------------------- | -------------------------------------------------------------------------------- |
| Acquire request     | `POST /acquire/` (polls `GET /acquire/{lock-id}/` until acquired)                |
| Heartbeat           | `POST /lease/{lock-id}/heartbeat`                                                |
| Release request     | `POST /lease/{lock-id}/release` (also used to withdraw a queued acquire request) |

- [docs/design.md](docs/design.md): Design decisions and rationale
- [docs/testing.md](docs/testing.md): Unit, integration, runner behavior, and E2E tests and results
- [CHANGELOG.md](CHANGELOG.md)

## Development

```sh
npm ci
npm run lint && npm run typecheck
npm test                 # Unit tests
npm run package          # Bundle dist/ (commit this)
npm run test:integration # Run main -> daemon -> release -> post against a mock server
```

E2E tests require a dedicated Jenkins instance; see [e2e/server/README.md](e2e/server/README.md).

## License

[MIT](LICENSE). The `dist/` bundle includes third-party packages (all under the MIT License), with copyright notices and license texts in [dist/licenses.txt](dist/licenses.txt). That file is regenerated by `npm run package`. Builds fail if any package outside the allowed permissive licenses (MIT, ISC, BSD, Apache-2.0) is introduced.
