/**
 * A local HTTP server answering the slskd routes Kima calls, with slskd's reply shapes, and nothing else: any other
 * request is recorded in `unmatched` and answered 404, so a test that checks `unmatched` is empty fails on a route
 * slskd does not have. Every request is recorded in `requests`. Where each behaviour comes from in slskd's source is
 * in the "slskd source" section of ticket 36.
 *
 * Routes (`enqueueStatus` overrides the enqueue's status):
 * - `GET /api/v0/application`: the server's connection state.
 * - `POST /api/v0/transfers/downloads/{username}`: 201 `{ enqueued, failed }`, in camelCase (an assumption; slskd's
 *   other replies are). A transfer's id is a new GUID, and its entry is written, in state `Queued, Locally`, before
 *   the reply. A file whose transfer has not completed is answered in `failed` as "Skipped: Already in progress" and
 *   left alone. A completed entry for the file is marked removed and superseded by the new one. A status of 400 or
 *   more writes nothing. `holdEnqueue` stands for the peer lookup and connect that come before the write. How a
 *   `failed` entry is shaped is not known, so Kima only logs it and `failedEntry` builds one. `enqueueReply` gives
 *   a 201 body slskd never does, such as one naming no file, to test what Kima does with a reply it cannot read.
 *   Two queue requests are admitted at a time, across every caller, each held until its reply is sent; a third is
 *   answered 429 at once with nothing written, and is recorded in `turnedAway`. `busyWith` stands for other users'
 *   requests holding the places.
 * - `GET /api/v0/transfers/downloads`: transfers grouped by user and directory; a removed entry is left out.
 * - `DELETE /api/v0/transfers/downloads/{username}/{id}?remove=`: 400 for an id that is not a GUID, else 204 whether
 *   or not the id is known, as the cancel's result is ignored and `username` is unused. A transfer that has not
 *   completed becomes `Completed, Cancelled` and stays listed; a completed one is left alone, and `remove=true` only
 *   hides it.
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
  /** Replaces the 201 body an enqueue answers, until reset, with nothing written; null answers as slskd does. */
  enqueueReply: unknown
  /** Builds one entry of the reply's `failed`. */
  failedEntry: (filename: string, message: string) => unknown
  /** Holds the next enqueue request to arrive, with nothing written, until the returned function is called. Each call
   *  holds one request of its own, and its release lifts only that hold. */
  holdEnqueue(): () => void
  /** Takes `places` of the two queue-request places, as other users' requests would, until the returned function is
   *  called. */
  busyWith(places: number): () => void
  /** How long a turned-away enqueue request waits before its 429 is written, until reset. */
  answerAfterMs: number
  requests: FakeRequest[]
  /** The queue requests answered 429 because two were already in progress. */
  turnedAway: FakeRequest[]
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
const ENQUEUES_AT_ONCE = 2
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function directoryOf(filename: string): string {
  const cut = Math.max(filename.lastIndexOf('\\'), filename.lastIndexOf('/'))
  return cut < 0 ? '' : filename.slice(0, cut)
}

export async function startFakeSlskd(): Promise<FakeSlskd> {
  let inProgress = 0
  const others = new Set<() => void>()
  const holds = new Set<{ done: Promise<void>; release: () => void; claimed: boolean }>()
  const fake: FakeSlskd = {
    url: () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    transfers: [],
    enqueueState: DEFAULT_ENQUEUE_STATE,
    enqueueStatus: 201,
    listReply: null,
    enqueueReply: null,
    failedEntry: DEFAULT_FAILED_ENTRY,
    newId: randomUUID,
    holdEnqueue() {
      let resolveHold = () => {}
      const done = new Promise<void>((resolve) => (resolveHold = resolve))
      const hold = {
        claimed: false,
        done,
        release: () => {
          holds.delete(hold)
          resolveHold()
        },
      }
      holds.add(hold)
      return hold.release
    },
    busyWith(places) {
      inProgress += places
      const release = () => {
        if (!others.delete(release)) return
        inProgress -= places
      }
      others.add(release)
      return release
    },
    answerAfterMs: 0,
    requests: [],
    turnedAway: [],
    unmatched: [],
    reset() {
      fake.transfers = []
      fake.enqueueState = DEFAULT_ENQUEUE_STATE
      fake.enqueueStatus = 201
      fake.listReply = null
      fake.enqueueReply = null
      fake.failedEntry = DEFAULT_FAILED_ENTRY
      fake.newId = randomUUID
      for (const h of [...holds]) h.release()
      for (const release of [...others]) release()
      fake.requests = []
      fake.turnedAway = []
      fake.answerAfterMs = 0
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
      if (fake.enqueueReply) return { status: 201, body: fake.enqueueReply }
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
      const id = decodeURIComponent(cancel[2])
      if (!GUID.test(id)) return { status: 400 }
      const t = fake.transfers.find((x) => x.id === id)
      if (!t) return { status: 204 }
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
      try {
        const parsed = new URL(req.url ?? '/', 'http://fake')
        const recorded: FakeRequest = {
          method: req.method ?? '',
          path: parsed.pathname,
          query: Object.fromEntries(parsed.searchParams),
          body: raw ? JSON.parse(raw) : undefined,
        }
        fake.requests.push(recorded)
        const enqueueing = recorded.method === 'POST' && /^\/api\/v0\/transfers\/downloads\/[^/]+$/.test(recorded.path)
        if (enqueueing && inProgress >= ENQUEUES_AT_ONCE) {
          fake.turnedAway.push(recorded)
          if (fake.answerAfterMs > 0) await new Promise((resolve) => setTimeout(resolve, fake.answerAfterMs))
          res.writeHead(429, { 'Content-Type': 'text/plain' })
          res.end('Only one concurrent operation is permitted. Wait until the previous request completes')
          return
        }
        if (enqueueing) inProgress++
        try {
          const hold = enqueueing ? [...holds].find((h) => !h.claimed) : undefined
          if (hold) {
            hold.claimed = true
            await hold.done
          }
          const reply = answer(recorded)
          if (!reply) fake.unmatched.push(recorded)
          const { status, body } = reply ?? { status: 404, body: {} }
          res.writeHead(status, { 'Content-Type': 'application/json' })
          res.end(body === undefined ? undefined : JSON.stringify(body))
        } finally {
          if (enqueueing) inProgress--
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain' })
        res.end(String(err))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return fake
}
