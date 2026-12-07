/**
 * What the slskd client swallows is still logged, so a person reading the log can see why a search ended
 * early or a connection was dropped: a reply that is not JSON and a search whose progress cannot be read (debug), and
 * a health poll that cannot reach slskd (warn).
 */
import http from 'http'
import type { AddressInfo } from 'net'
import { SlskdClient, configureSlskd, peekSlskdConfig } from '../slskd-client'
import { logger } from '../../../utils/logger'
import { expectLog } from '../../../__tests__/helpers/expectedLogs'

let server: http.Server
let saved: ReturnType<typeof peekSlskdConfig>
let route: (method: string, path: string) => { status: number; body?: string }

beforeAll(async () => {
  saved = peekSlskdConfig()
  server = http.createServer((req, res) => {
    const { status, body } = route(req.method ?? '', req.url ?? '')
    res.writeHead(status, { 'Content-Type': 'text/plain' })
    res.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  configureSlskd({ url: `http://127.0.0.1:${port}`, apiKey: 'k', downloads: '/nowhere' })
})

afterAll(async () => {
  configureSlskd({ url: saved.url, apiKey: saved.apiKey, downloads: saved.downloads })
  await new Promise((resolve) => server.close(resolve))
})

afterEach(() => jest.restoreAllMocks())

/** A client with its health timer captured, and the first read of slskd's state (made by the constructor) settled. */
async function clientWithCapturedTimer() {
  const intervals: Array<() => unknown> = []
  jest.spyOn(global, 'setInterval').mockImplementation(((fn: () => unknown) => {
    intervals.push(fn)
    return { unref() {} } as unknown as NodeJS.Timeout
  }) as unknown as typeof setInterval)
  const client = new SlskdClient()
  client.server.conn.on('error', () => undefined)
  await new Promise((resolve) => setTimeout(resolve, 100))
  return { client, poll: () => intervals[intervals.length - 1]() }
}

it('logs a search whose progress cannot be read, and polls on to the end of its time', async () => {
  expectLog('warn')
  const debug = jest.spyOn(logger, 'debug').mockImplementation(() => {})
  route = (method, path) => {
    if (method === 'POST' && path === '/api/v0/searches') return { status: 200, body: JSON.stringify({ id: 's1' }) }
    if (method === 'GET' && path === '/api/v0/searches/s1/responses') return { status: 200, body: '[]' }
    if (method === 'GET' && path === '/api/v0/searches/s1') return { status: 500, body: 'broken' }
    return { status: 200, body: JSON.stringify({ server: { isConnected: true } }) }
  }
  const { client } = await clientWithCapturedTimer()

  const results = await client.search('anything', { timeout: 500 })
  client.destroy()

  expect(results).toEqual([])
  expect(debug).toHaveBeenCalledWith(expect.stringContaining("could not read search s1's progress, polling on"))
})

it('logs a reply that is not JSON, and reads it as text', async () => {
  const debug = jest.spyOn(logger, 'debug').mockImplementation(() => {})
  route = () => ({ status: 200, body: 'plain words' })

  const { client } = await clientWithCapturedTimer()
  client.destroy()

  expect(debug).toHaveBeenCalledWith(expect.stringContaining('/api/v0/application answered with a body that is not JSON'))
})

it('logs a health poll that cannot reach slskd, and counts the connection as lost', async () => {
  const warned = expectLog('warn')
  route = () => ({ status: 200, body: JSON.stringify({ server: { isConnected: true } }) })
  const { client, poll } = await clientWithCapturedTimer()
  const closed = jest.fn()
  client.server.conn.on('close', closed)
  const { url, apiKey, downloads } = peekSlskdConfig()
  configureSlskd({ url: 'http://127.0.0.1:1', apiKey, downloads })

  try {
    await poll()
  } finally {
    configureSlskd({ url, apiKey, downloads })
    client.destroy()
  }

  expect(closed).toHaveBeenCalled()
  expect(warned).toHaveBeenCalledWith(expect.stringContaining('could not read its connection state, so it counts as disconnected'))
})
