/**
 * An slskd request that fails says so in a sentence a person can read: slskd's status, never its reply body or the
 * route, which go to the log.
 */
import http from 'http'
import type { AddressInfo } from 'net'
import { SlskdClient, configureSlskd, peekSlskdConfig } from '../slskd-client'
import { IntegrationError } from '../../../utils/errors'
import { expectLog } from '../../../__tests__/helpers/expectedLogs'

let server: http.Server
let saved: ReturnType<typeof peekSlskdConfig>

beforeAll(async () => {
  saved = peekSlskdConfig()
  server = http.createServer((_req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ detail: 'Could not open /var/slskd/data/slskd.db' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  configureSlskd({ url: `http://127.0.0.1:${port}`, apiKey: 'k', downloads: '/nowhere' })
})

afterAll(async () => {
  configureSlskd({ url: saved.url, apiKey: saved.apiKey, downloads: saved.downloads })
  await new Promise((resolve) => server.close(resolve))
})

it('fails with slskd\'s status and no reply body when slskd answers with an error', async () => {
  expectLog('warn')
  const client = new SlskdClient()
  const connectFailure = new Promise<unknown>((resolve) => client.server.conn.once('error', resolve))
  const failure = await client.login('u', 'p').catch((e: unknown) => e)
  const connectError = await connectFailure
  client.destroy()

  for (const err of [failure, connectError]) {
    expect(err).toBeInstanceOf(IntegrationError)
    expect((err as Error).message).toBe('slskd answered with an error (HTTP 500)')
  }
})
