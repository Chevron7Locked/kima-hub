/**
 * An slskd request that fails says so in a sentence a person can read: slskd's status, never its reply body or the
 * route, which go to the log.
 */
import http from 'http'
import type { AddressInfo } from 'net'
import { SlskdClient, configureSlskd, peekSlskdConfig } from '../slskd-client'
import { IntegrationError } from '../../../utils/errors'
import { expectLog } from '../../../__tests__/helpers/expectedLogs'
import { logger } from '../../../utils/logger'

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

/** Runs `run` against a server that answers each request with `handle`, putting the configured slskd back after. */
async function against(handle: http.RequestListener, run: () => Promise<void>): Promise<void> {
  const cutOff = http.createServer(handle)
  await new Promise<void>((resolve) => cutOff.listen(0, '127.0.0.1', resolve))
  const before = peekSlskdConfig()
  configureSlskd({ url: `http://127.0.0.1:${(cutOff.address() as AddressInfo).port}`, apiKey: 'k', downloads: '/nowhere' })
  try {
    await run()
  } finally {
    configureSlskd({ url: before.url, apiKey: before.apiKey, downloads: before.downloads })
    cutOff.closeAllConnections()
    await new Promise((resolve) => cutOff.close(resolve))
  }
}

const HUNG = Symbol('hung')
async function within(ms: number, work: Promise<unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([work, new Promise((resolve) => (timer = setTimeout(() => resolve(HUNG), ms)))])
  } finally {
    clearTimeout(timer)
  }
}

it('fails when slskd drops the connection part way through its reply', async () => {
  expectLog('warn')
  await against(
    (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '200' })
      res.write('{"server":{"isConn')
      setTimeout(() => res.socket?.destroy(), 20)
    },
    async () => {
      const client = new SlskdClient()
      client.server.conn.on('error', () => {})
      const failure = await within(2000, client.login('u', 'p').catch((e: unknown) => e))
      client.destroy()

      expect(failure).toBeInstanceOf(IntegrationError)
      expect((failure as Error).message).toBe('slskd cut off its reply')
      expect((failure as IntegrationError).retryable).toBe(true)
    },
  )
})

afterEach(() => jest.restoreAllMocks())

it('fails a queue request whose reply stalls part way by the idle timeout, without logging it as cut off', async () => {
  const logged = expectLog('warn')
  const debugged = jest.spyOn(logger, 'debug')
  await against(
    (req, res) => {
      if (req.method !== 'POST') return res.writeHead(200).end('{"server":{"isConnected":true}}')
      res.writeHead(201, { 'Content-Type': 'application/json', 'Content-Length': '200' })
      res.write('{"enqueued":[')
    },
    async () => {
      const client = new SlskdClient({ enqueueCapMs: 150 })
      client.server.conn.on('error', () => {})
      const dl = await client.download('some peer', 'Music\\01.flac')
      const failure = await within(
        2000,
        new Promise((resolve) => dl.events.once('error', resolve)),
      )
      await new Promise((resolve) => setTimeout(resolve, 50))
      client.destroy()

      expect((failure as Error).message).toBe('slskd could not queue the download')
      expect(logged).toHaveBeenCalledWith(expect.stringContaining('took too long'))
      expect(debugged).not.toHaveBeenCalledWith(expect.stringMatching(/POST .* cut off/))
    },
  )
})

it('stays destroyed when its connection check is answered after it was destroyed', async () => {
  await against(
    (_req, res) => {
      setTimeout(() => res.writeHead(200).end('{"server":{"isConnected":true}}'), 100)
    },
    async () => {
      const client = new SlskdClient()
      client.destroy()
      await new Promise((resolve) => setTimeout(resolve, 250))

      expect(client.server.conn.destroyed).toBe(true)
    },
  )
})

it('reads a file name whose multibyte character arrives split across two chunks', async () => {
  const name = 'Music\\Björk\\01 Jóga.flac'
  const reply = Buffer.from(
    JSON.stringify([{ username: 'peer', hasFreeUploadSlot: true, files: [{ filename: name, size: 10 }] }]),
  )
  const cut = reply.indexOf(Buffer.from('ö')) + 1
  await against(
    (req, res) => {
      const url = req.url ?? ''
      if (req.method === 'POST') return res.writeHead(200).end('{"id":"s1"}')
      if (req.method === 'DELETE') return res.writeHead(204).end()
      if (!url.endsWith('/responses')) return res.writeHead(200).end('{"isComplete":true}')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.write(reply.subarray(0, cut))
      setTimeout(() => res.end(reply.subarray(cut)), 30)
    },
    async () => {
      const client = new SlskdClient()
      client.server.conn.on('error', () => {})
      const found = await client.search('bjork', { timeout: 5000 })
      client.destroy()

      expect(found[0].files[0].filename).toBe(name)
    },
  )
})
