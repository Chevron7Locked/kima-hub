/**
 * A local HTTP server answering the slskd routes Kima calls, with slskd's reply shapes, and nothing else: any other
 * request is recorded in `unmatched` and answered 404, so a test that checks `unmatched` is empty fails on a route
 * slskd does not have. Every request is recorded in `requests`.
 *
 * Routes, each as slskd's own controller action answers it (`enqueueStatus` overrides the enqueue's):
 * - `GET /api/v0/application` (`ApplicationController`'s `[HttpGet]`): the server's connection state.
 * - `POST /api/v0/transfers/downloads/{username}` (`TransfersController.EnqueueAsync`): 201 `{ enqueued, failed }`.
 *   `enqueued` holds the written entries with their `id`. A file already listed and not completed is answered in
 *   `failed` as "Skipped: Already in progress", and its entry is left alone; a completed entry is replaced by the new
 *   one, which the list then leaves out. The entry is written before the reply, as `DownloadService.EnqueueAsync`
 *   does; a status of 400 or more (the controller's catch) writes nothing. `holdEnqueue` stands for the peer lookup
 *   and connect that come before the write. Not recorded from a live slskd: the shape of a `failed` entry (a
 *   `(Filename, Message)` tuple in the source) is a guess (most likely `{}`), `failedEntry` builds it.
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
  /** The state a newly enqueued transfer starts in. */
  enqueueState: string
  /** The status an enqueue answers; 400 or more answers with no transfer written. */
  enqueueStatus: number
  /** Makes the id of a newly written transfer: a GUID, as slskd's, unless a test wants another. */
  newId: () => string
  /** Replaces the body the list answers with, until reset; null answers the transfers. */
  listReply: (() => unknown) | null
  /** Builds one entry of the reply's `failed`. */
  failedEntry: (filename: string, message: string) => unknown
  /** Makes enqueue requests wait, with nothing written, until the returned function is called. */
  holdEnqueue(): () => void
  requests: FakeRequest[]
  unmatched: FakeRequest[]
  /** Clears the transfers and the recorded requests, and restores the default enqueue state. */
  reset(): void
  /** Resolves once a recorded request matches, or rejects after `ms`. */
  waitForRequest(match: (r: FakeRequest) => boolean, ms?: number): Promise<FakeRequest>
  close(): Promise<void>
}

const DEFAULT_ENQUEUE_STATE = 'Queued, Remotely'
// slskd's `Failed` is a C# ValueTuple list, which System.Text.Json most likely writes as `{}`: no filename, no message
const DEFAULT_FAILED_ENTRY = () => ({})
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function directoryOf(filename: string): string {
  const cut = Math.max(filename.lastIndexOf('\\'), filename.lastIndexOf('/'))
  return cut < 0 ? '' : filename.slice(0, cut)
}

export async function startFakeSlskd(): Promise<FakeSlskd> {
  let held: Promise<void> | null = null
  const fake: FakeSlskd = {
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    transfers: [],
    enqueueState: DEFAULT_ENQUEUE_STATE,
    enqueueStatus: 201,
    listReply: null,
    failedEntry: DEFAULT_FAILED_ENTRY,
    newId: randomUUID,
    holdEnqueue() {
      let release = () => {}
      held = new Promise<void>((resolve) => (release = resolve))
      return release
    },
    requests: [],
    unmatched: [],
    reset() {
      fake.transfers = []
      fake.enqueueState = DEFAULT_ENQUEUE_STATE
      fake.enqueueStatus = 201
      fake.listReply = null
      fake.failedEntry = DEFAULT_FAILED_ENTRY
      fake.newId = randomUUID
      held = null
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
    if (method === 'GET' && path === '/api/v0/transfers/downloads') {
      return { status: 200, body: fake.listReply ? fake.listReply() : listing() }
    }

    const enqueue = path.match(/^\/api\/v0\/transfers\/downloads\/([^/]+)$/)
    if (method === 'POST' && enqueue) {
      const username = decodeURIComponent(enqueue[1])
      if (fake.enqueueStatus >= 400) return { status: fake.enqueueStatus, body: 'slskd could not enqueue' }
      const enqueued: FakeTransfer[] = []
      const failed: unknown[] = []
      for (const r of (req.body as Array<{ filename: string; size?: number }>) ?? []) {
        const existing = fake.transfers.find((t) => t.username === username && t.filename === r.filename)
        if (existing && !existing.state.startsWith('Completed')) {
          failed.push(fake.failedEntry(r.filename, 'Skipped: Already in progress'))
          continue
        }
        // slskd marks a completed entry for the file removed, and its list leaves removed entries out.
        fake.transfers = fake.transfers.filter((t) => t !== existing)
        const t: FakeTransfer = {
          id: fake.newId(),
          username,
          filename: r.filename,
          size: r.size ?? 0,
          state: fake.enqueueState,
          bytesTransferred: 0,
        }
        fake.transfers.push(t)
        enqueued.push(t)
      }
      return { status: fake.enqueueStatus, body: { enqueued: enqueued.map((t) => ({ ...t, direction: 'Download' })), failed } }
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
    req.on('end', async () => {
      const parsed = new URL(req.url ?? '/', 'http://fake')
      const recorded: FakeRequest = {
        method: req.method ?? '',
        path: parsed.pathname,
        query: Object.fromEntries(parsed.searchParams),
        body: raw ? JSON.parse(raw) : undefined,
      }
      fake.requests.push(recorded)
      const enqueueing = recorded.method === 'POST' && /^\/api\/v0\/transfers\/downloads\/[^/]+$/.test(recorded.path)
      if (enqueueing && held) await held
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
