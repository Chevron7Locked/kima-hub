/**
 * A local HTTP server answering the slskd routes Kima calls, with slskd's reply shapes, and nothing else: any other
 * request is recorded in `unmatched` and answered 404, so a test that checks `unmatched` is empty fails on a route
 * slskd does not have. Every request is recorded in `requests`.
 *
 * Routes, each as slskd's own controller action answers it (`enqueueStatus` overrides the enqueue's):
 * - `GET /api/v0/application` (`ApplicationController`'s `[HttpGet]`): the server's connection state.
 * - `POST /api/v0/transfers/downloads/{username}` (`TransfersController.EnqueueAsync`): 201 `{ enqueued, failed }`. A
 *   file already listed and not completed is answered with its entry; a completed entry is replaced by the new one.
 * - `GET /api/v0/transfers/downloads` (`TransfersController.GetDownloadsAsync`): transfers grouped by user and
 *   directory.
 * - `DELETE /api/v0/transfers/downloads/{username}/{id}?remove=` (`TransfersController.CancelDownloadAsync`): 400 for
 *   an id that is not a GUID, 404 for an unknown one, else 204. A transfer not yet completed becomes
 *   `Completed, Cancelled` and stays listed, because slskd's `remove` only drops a transfer already completed.
 */
import http from 'http'
import { randomUUID } from 'crypto'
import type { AddressInfo } from 'net'

interface FakeTransfer {
  id: string
  username: string
  filename: string
  size: number
  state: string
  bytesTransferred: number
}

export interface FakeRequest {
  method: string
  path: string
  query: Record<string, string>
  body?: unknown
}

export interface FakeSlskd {
  url(): string
  /** The transfers slskd tracks; tests may add, change or remove them at any time. */
  transfers: FakeTransfer[]
  /** The state a newly enqueued transfer starts in; null enqueues it without listing it yet. */
  enqueueState: string | null
  /** The status an enqueue answers after queuing; set it to stand for a reply that failed after the transfer landed. */
  enqueueStatus: number
  requests: FakeRequest[]
  unmatched: FakeRequest[]
  /** Clears the transfers and the recorded requests, and restores the default enqueue state. */
  reset(): void
  /** Resolves once a recorded request matches, or rejects after `ms`. */
  waitForRequest(match: (r: FakeRequest) => boolean, ms?: number): Promise<FakeRequest>
  close(): Promise<void>
}

const DEFAULT_ENQUEUE_STATE = 'Queued, Remotely'
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function directoryOf(filename: string): string {
  const cut = Math.max(filename.lastIndexOf('\\'), filename.lastIndexOf('/'))
  return cut < 0 ? '' : filename.slice(0, cut)
}

export async function startFakeSlskd(): Promise<FakeSlskd> {
  const fake: FakeSlskd = {
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    transfers: [],
    enqueueState: DEFAULT_ENQUEUE_STATE,
    enqueueStatus: 201,
    requests: [],
    unmatched: [],
    reset() {
      fake.transfers = []
      fake.enqueueState = DEFAULT_ENQUEUE_STATE
      fake.enqueueStatus = 201
      fake.requests = []
      fake.unmatched = []
    },
    waitForRequest(match, ms = 5000) {
      return new Promise((resolve, reject) => {
        const deadline = Date.now() + ms
        const check = () => {
          const found = fake.requests.find(match)
          if (found) return resolve(found)
          if (Date.now() > deadline) return reject(new Error('no matching request reached the fake slskd'))
          setTimeout(check, 10)
        }
        check()
      })
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }

  function listing() {
    const users = new Map<string, Map<string, FakeTransfer[]>>()
    for (const t of fake.transfers) {
      const dirs = users.get(t.username) ?? new Map<string, FakeTransfer[]>()
      users.set(t.username, dirs)
      const dir = directoryOf(t.filename)
      dirs.set(dir, [...(dirs.get(dir) ?? []), t])
    }
    return [...users].map(([username, dirs]) => ({
      username,
      directories: [...dirs].map(([directory, files]) => ({
        directory,
        fileCount: files.length,
        files: files.map((f) => ({
          ...f,
          direction: 'Download',
          percentComplete: f.size ? (f.bytesTransferred * 100) / f.size : 0,
        })),
      })),
    }))
  }

  function answer(req: FakeRequest): { status: number; body?: unknown } | null {
    const { method, path } = req
    if (method === 'GET' && path === '/api/v0/application') {
      return { status: 200, body: { server: { isConnected: true, isLoggedIn: true } } }
    }
    if (method === 'GET' && path === '/api/v0/transfers/downloads') return { status: 200, body: listing() }

    const enqueue = path.match(/^\/api\/v0\/transfers\/downloads\/([^/]+)$/)
    if (method === 'POST' && enqueue) {
      const username = decodeURIComponent(enqueue[1])
      const enqueued = ((req.body as Array<{ filename: string; size?: number }>) ?? []).map((r) => {
        const existing = fake.transfers.find((t) => t.username === username && t.filename === r.filename)
        if (existing && !existing.state.startsWith('Completed')) return existing
        // slskd marks a completed entry for the file removed, and its list leaves removed entries out.
        fake.transfers = fake.transfers.filter((t) => t !== existing)
        const t: FakeTransfer = {
          id: randomUUID(),
          username,
          filename: r.filename,
          size: r.size ?? 0,
          state: fake.enqueueState ?? DEFAULT_ENQUEUE_STATE,
          bytesTransferred: 0,
        }
        if (fake.enqueueState !== null) fake.transfers.push(t)
        return t
      })
      return { status: fake.enqueueStatus, body: { enqueued, failed: [] } }
    }

    const cancel = path.match(/^\/api\/v0\/transfers\/downloads\/([^/]+)\/([^/]+)$/)
    if (method === 'DELETE' && cancel && path !== '/api/v0/transfers/downloads/all/completed') {
      const username = decodeURIComponent(cancel[1])
      const id = decodeURIComponent(cancel[2])
      if (!GUID.test(id)) return { status: 400 }
      const t = fake.transfers.find((x) => x.id === id && x.username === username)
      if (!t) return { status: 404 }
      const wasCompleted = t.state.startsWith('Completed')
      if (!wasCompleted) t.state = 'Completed, Cancelled'
      if (wasCompleted && req.query.remove === 'true') fake.transfers = fake.transfers.filter((x) => x !== t)
      return { status: 204 }
    }
    return null
  }

  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()))
    req.on('end', () => {
      const parsed = new URL(req.url ?? '/', 'http://fake')
      const recorded: FakeRequest = {
        method: req.method ?? '',
        path: parsed.pathname,
        query: Object.fromEntries(parsed.searchParams),
        body: raw ? JSON.parse(raw) : undefined,
      }
      fake.requests.push(recorded)
      const reply = answer(recorded)
      if (!reply) fake.unmatched.push(recorded)
      const { status, body } = reply ?? { status: 404, body: {} }
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(body === undefined ? undefined : JSON.stringify(body))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return fake
}
