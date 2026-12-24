import { RemoteApiClient } from '../client.js'
import { coreIo } from '../core-io.js'
import { timingFromEnv } from '../defaults.js'
import { systemClock } from '../session.js'
import { runUpdate } from '../update.js'
import { errorMessage } from '../util.js'

try {
  await runUpdate({
    io: coreIo,
    env: process.env,
    clock: systemClock,
    timing: timingFromEnv(process.env),
    createApi: (connection) => new RemoteApiClient(connection)
  })
} catch (e) {
  coreIo.setFailed(`Unexpected error: ${errorMessage(e)}`)
}
process.exit()
