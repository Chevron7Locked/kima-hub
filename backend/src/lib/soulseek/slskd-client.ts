/**
 * slskd REST adapter implementing ISlskClient: Kima drives search and download
 * over HTTP while slskd handles the Soulseek network. Selected by client.ts.
 */

import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import http from 'http'
import https from 'https'
import fs from 'fs'

import { logger } from '../../utils/logger'
import { IntegrationError } from '../../utils/errors'
import { PeerFaultError } from './errors'
import { findFinishedFile } from './finishedFile'
import type { Download, SlskDownloadEventEmitter } from './downloads'
import type { FileSearchResponse } from './messages/from/peer'
import type { FileAttribute } from './messages/common'

// Defaults come from the environment; configureSlskd() overrides them from user settings.
let SLSKD_URL = process.env.SLSKD_URL || 'http://gluetun-slsk:5030'
let SLSKD_API_KEY = process.env.SLSKD_API_KEY || ''
let SLSKD_DOWNLOADS = process.env.SLSKD_DOWNLOADS || '/soulseek-downloads'

/**
 * Overrides the slskd connection settings; an empty url or downloads path is ignored so it never clobbers a working
 * default.
 */
export function configureSlskd(opts: { url?: string | null; apiKey?: string | null; downloads?: string | null }): void {
  if (opts.url) SLSKD_URL = opts.url
  if (opts.apiKey != null) SLSKD_API_KEY = opts.apiKey
  if (opts.downloads) SLSKD_DOWNLOADS = opts.downloads
}

/** The current slskd connection settings, so the connection test can restore them after probing a candidate URL. */
export function peekSlskdConfig(): { url: string; apiKey: string; downloads: string } {
  return { url: SLSKD_URL, apiKey: SLSKD_API_KEY, downloads: SLSKD_DOWNLOADS }
}

function slskdRequest(method: string, urlPath: string, body?: unknown, timeoutMs = 30000): Promise<any> {
  return new Promise((resolve, reject) => {
    let timedOut = false
    const base = new URL(SLSKD_URL)
    // An https:// slskd goes over TLS, never plaintext, which would leak the API key
    const isHttps = base.protocol === 'https:'
    const transport = isHttps ? https : http
    const opts: http.RequestOptions = {
      hostname: base.hostname,
      port: base.port || (isHttps ? 443 : 80),
      path: urlPath,
      method,
      headers: { 'Content-Type': 'application/json' } as Record<string, string>,
      timeout: timeoutMs,
    }
    if (SLSKD_API_KEY) (opts.headers as Record<string, string>)['X-API-Key'] = SLSKD_API_KEY

    const req = transport.request(opts, (res) => {
      let data = ''
      // A reply cut off part way ends with 'error' and 'close', never 'end'.
      let cutOffSeen = false
      const cutOff = () => {
        if (cutOffSeen || timedOut) return
        cutOffSeen = true
        logger.debug(`[slskd] ${method} ${urlPath} was cut off part way through its reply`)
        reject(new IntegrationError('slskd cut off its reply', 'soulseek', true))
      }
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => (data += chunk))
      res.on('error', cutOff)
      res.on('close', () => {
        if (!res.complete) cutOff()
      })
      res.on('end', () => {
        if (res.statusCode! >= 400) {
          logger.warn(`[slskd] ${method} ${urlPath} answered ${res.statusCode}: ${data.slice(0, 200)}`)
          const retryable = res.statusCode! >= 500
          reject(
            new IntegrationError(`slskd answered with an error (HTTP ${res.statusCode})`, 'soulseek', retryable, res.statusCode)
          )
          return
        }
        if (res.statusCode === 204 || !data) {
          resolve(null)
          return
        }
        try {
          resolve(JSON.parse(data))
        } catch {
          logger.debug(`[slskd] ${method} ${urlPath} answered with a body that is not JSON; read as text`)
          resolve(data)
        }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => {
      timedOut = true
      req.destroy()
      logger.debug(`[slskd] ${method} ${urlPath} timed out`)
      reject(new IntegrationError('slskd took too long to answer', 'soulseek', true))
    })
    if (body != null) req.write(JSON.stringify(body))
    req.end()
  })
}

const slskdGet = (p: string) => slskdRequest('GET', p)
const slskdPost = (p: string, b?: unknown, timeoutMs?: number) => slskdRequest('POST', p, b, timeoutMs)
const slskdDelete = (p: string) => slskdRequest('DELETE', p)
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** Waits `ms`, or less when the stream closes first, so a download let go of is cancelled at once. */
const sleepUntilClosed = (ms: number, stream: PassThrough) =>
  new Promise<void>((resolve) => {
    if (stream.destroyed) return resolve()
    const done = () => {
      clearTimeout(timer)
      stream.off('close', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    stream.once('close', done)
  })

/** Failed reads of slskd's state, one after another, that count its connection as lost. */
const HEALTH_READS_TO_DROP = 3

class FakeServerConn extends EventEmitter {
  destroyed = false
  writable = true
  private _healthInterval: ReturnType<typeof setInterval> | null = null
  private _failedReads = 0

  markConnected(): void {
    this.destroyed = false
    this.writable = true
    process.nextTick(() => this.emit('connect'))
    this._startHealthPoll()
  }

  markDisconnected(): void {
    if (this.destroyed) return
    this.destroyed = true
    this.writable = false
    this._stopHealthPoll()
    this.emit('close')
  }

  private _startHealthPoll(): void {
    this._stopHealthPoll()
    this._failedReads = 0
    this._healthInterval = setInterval(async () => {
      try {
        const app = await slskdGet('/api/v0/application')
        this._failedReads = 0
        if (!app.server || !app.server.isConnected) this.markDisconnected()
      } catch (error: any) {
        if (this.destroyed) return
        this._failedReads++
        logger.warn(
          `[slskd] could not read its connection state (${this._failedReads} of ${HEALTH_READS_TO_DROP} in a row): ${error?.message ?? error}`
        )
        // One failed read says nothing of the connection, and dropping it would end every download in flight.
        if (this._failedReads >= HEALTH_READS_TO_DROP) this.markDisconnected()
      }
    }, 30000)
    if (this._healthInterval.unref) this._healthInterval.unref()
  }

  private _stopHealthPoll(): void {
    if (this._healthInterval) {
      clearInterval(this._healthInterval)
      this._healthInterval = null
    }
  }

  destroy(): void {
    this.markDisconnected()
  }
}

interface SlskdSearchFile {
  filename: string
  size: number
  length?: number
  sampleRate?: number
  bitDepth?: number
  isLocked?: boolean
}

interface SlskdSearchResponse {
  username: string
  hasFreeUploadSlot: boolean
  uploadSpeed?: number
  queueLength?: number
  token?: number
  files?: SlskdSearchFile[]
}

interface SlskdTransferFile {
  id: string
  filename: string
  size?: number
  bytesTransferred?: number
  state?: string
  placeInQueue?: number
}

interface SlskdTransferDirectory {
  files?: SlskdTransferFile[]
}

interface SlskdTransferUserBlock {
  username: string
  directories?: SlskdTransferDirectory[]
}

/** The id slskd gave the transfer it wrote for `filename`, or null when the reply holds none. */
function enqueuedId(reply: unknown, filename: string): string | null {
  const enqueued = (reply as { enqueued?: unknown } | null)?.enqueued
  if (!Array.isArray(enqueued)) return null
  const entry = enqueued.find((e) => e?.filename === filename && typeof e?.id === 'string' && e.id)
  return entry ? entry.id : null
}

/** What the caller of a retried download waits for it; a queue request is given up on before then. */
export const DOWNLOAD_RETRY_TIMEOUT_MS = 60_000

/** A queue request slskd has not answered, and the file it asks for. */
interface QueueRequest {
  username: string
  filename: string
}
type QueueOutcome = { reply: unknown } | { err: unknown }

// What this process owns at slskd, shared by every client: a reconnect makes a new client while the old one's
// downloads and queue requests are still ending, and a sweep by either must see both.
/** The ids of the transfers live downloads follow: the only ones this process owns. */
const heldTransfers = new Set<string>()
const queueRequests = new Set<QueueRequest>()
/** How many queue requests slskd admits at once; a third is answered 429 with nothing queued. */
const QUEUE_REQUESTS_AT_ONCE = 2
let turnsTaken = 0
const turnWaiters: Array<() => void> = []

function grantTurns(): void {
  while (turnsTaken < QUEUE_REQUESTS_AT_ONCE && turnWaiters.length > 0) {
    turnsTaken++
    turnWaiters.shift()!()
  }
}

/**
 * Waits for one of the process's two places to send a queue request, shared by every client and handed out in
 * order. Resolves to the function that gives the place back, or null when the stream closed before its turn came.
 */
function takeTurn(stream: PassThrough): Promise<(() => void) | null> {
  return new Promise((resolve) => {
    if (stream.destroyed) return resolve(null)
    let given = false
    const giveBack = () => {
      if (given) return
      given = true
      turnsTaken--
      grantTurns()
    }
    const onClose = () => {
      const at = turnWaiters.indexOf(granted)
      if (at >= 0) turnWaiters.splice(at, 1)
      resolve(null)
    }
    const granted = () => {
      stream.off('close', onClose)
      resolve(giveBack)
    }
    stream.once('close', onClose)
    turnWaiters.push(granted)
    grantTurns()
  })
}

/** Files (peer and name) whose sweep stood down for an unanswered request: owed once the last one ends. */
const owedSweeps = new Set<string>()

/** Why a transfer slskd ended without a file failed, in words a person reads; null for a state that has not ended. */
function endedReason(state: string): Error | null {
  if (!['completed', 'failed', 'cancelled', 'timedout', 'errored'].some((s) => state.includes(s))) return null
  if (state.includes('timedout')) return new PeerFaultError('slskd download timed out', 'timeout')
  if (state.includes('rejected')) return new IntegrationError('The Soulseek peer refused the download', 'soulseek')
  if (state.includes('errored')) return new IntegrationError('slskd could not finish the download', 'soulseek')
  if (state.includes('cancelled')) return new IntegrationError('The download was cancelled in slskd', 'soulseek')
  return new IntegrationError('slskd stopped the download', 'soulseek')
}

/** The HTTP status slskd answered a queue request with, when it answered with an error. */
function statusOf(outcome: QueueOutcome): number | undefined {
  return 'err' in outcome && outcome.err instanceof IntegrationError ? outcome.err.status : undefined
}

/** Whether slskd answered a queue request that it is busy (429): nothing was queued, and asking again may work. */
function wasTurnedAway(outcome: QueueOutcome): boolean {
  return statusOf(outcome) === 429
}

/** Whether slskd wrote no transfer for a request: it refused it with a 4xx, or named the file in `failed`. */
function wroteNothing(outcome: QueueOutcome): boolean {
  if ('err' in outcome) {
    const status = statusOf(outcome)
    return status !== undefined && status >= 400 && status < 500
  }
  const failed = (outcome.reply as { failed?: unknown } | null)?.failed
  return Array.isArray(failed) && failed.length > 0
}

/**
 * The vendored SlskClient's surface (login, search, download, removeDownload,
 * destroy, server.conn, loggedIn, downloads) served through slskd's REST API.
 */
export class SlskdClient extends EventEmitter {
  loggedIn = false
  downloads: Download[] = []
  server: { conn: FakeServerConn }

  private _fileSizeCache = new Map<string, number>()
  // Evicts the oldest entry (Map keeps insertion order) so the cache stays bounded
  private static readonly FILE_SIZE_CACHE_MAX = 10000

  private _cacheFileSize(key: string, size: number): void {
    if (this._fileSizeCache.size >= SlskdClient.FILE_SIZE_CACHE_MAX) {
      const oldest = this._fileSizeCache.keys().next().value
      if (oldest !== undefined) this._fileSizeCache.delete(oldest)
    }
    this._fileSizeCache.set(key, size)
  }

  private static readonly POLL_MS = 2000
  private static readonly MAX_POLLS = 300
  /**
   * How long a download waits for a queue request: past slskd's connect timeout (10 s in its example config; it
   * connects to the peer before it writes the transfer and answers), and 10 s inside the caller's retry timeout.
   */
  private static readonly ENQUEUE_WAIT_MS = DOWNLOAD_RETRY_TIMEOUT_MS - 10_000
  /** How long a download waits after slskd answers 429 before it asks again. */
  private static readonly BUSY_PAUSE_MS = 2000
  /** How long a request is kept open after its download gave up on it, to cancel what slskd writes late. */
  private static readonly ENQUEUE_CAP_MS = 180_000
  private readonly _pollMs: number
  private readonly _maxPolls: number
  private readonly _enqueueWaitMs: number
  private readonly _enqueueCapMs: number
  private readonly _busyPauseMs: number

  /**
   * A download's transfer is polled every `pollMs` and given up on after `maxPolls` polls; its queue request is
   * waited on for `enqueueWaitMs` (not counting the wait for its turn) and kept open for `enqueueCapMs`, and asked
   * again `busyPauseMs` after slskd answers 429.
   */
  constructor({
    pollMs = SlskdClient.POLL_MS,
    maxPolls = SlskdClient.MAX_POLLS,
    enqueueWaitMs = SlskdClient.ENQUEUE_WAIT_MS,
    enqueueCapMs = SlskdClient.ENQUEUE_CAP_MS,
    busyPauseMs = SlskdClient.BUSY_PAUSE_MS,
  } = {}) {
    super()
    this._pollMs = pollMs
    this._maxPolls = maxPolls
    this._enqueueWaitMs = enqueueWaitMs
    this._enqueueCapMs = enqueueCapMs
    this._busyPauseMs = busyPauseMs
    this.server = { conn: new FakeServerConn() }
    this._initConnection()
  }

  private async _initConnection(): Promise<void> {
    try {
      const app = await slskdGet('/api/v0/application')
      // A client destroyed before slskd answered stays destroyed: connecting it would start its health poll.
      if (this.server.conn.destroyed) return
      if (app && app.server) {
        this.server.conn.markConnected()
      } else {
        this.server.conn.emit('error', new IntegrationError('slskd answered in a way Kima does not understand', 'soulseek', true))
      }
    } catch (err: any) {
      if (err instanceof IntegrationError) return void this.server.conn.emit('error', err)
      logger.warn(`[slskd] unreachable: ${err?.message ?? err}`)
      this.server.conn.emit('error', new IntegrationError('slskd could not be reached', 'soulseek', true))
    }
  }

  async login(_username: string, _password: string, _timeout?: number): Promise<void> {
    const app = await slskdGet('/api/v0/application')
    if (!app.server || !app.server.isConnected || !app.server.isLoggedIn) {
      throw new IntegrationError('slskd is not connected to Soulseek network', 'soulseek', true)
    }
    this.loggedIn = true
  }

  async search(
    query: string,
    { timeout = 10000, onResult, maxResponses = 100 }: {
      timeout?: number
      onResult?: (result: FileSearchResponse) => void
      maxResponses?: number
    } = {}
  ): Promise<FileSearchResponse[]> {
    const searchResult = await slskdPost('/api/v0/searches', {
      searchText: query,
      responseLimit: maxResponses,
    })
    const searchId = searchResult.id

    const results: FileSearchResponse[] = []
    const seenUsers = new Set<string>()
    const deadline = Date.now() + timeout
    const POLL_INTERVAL = 1000

    try {
      while (Date.now() < deadline) {
        await sleep(POLL_INTERVAL)

        let responses: SlskdSearchResponse[]
        try {
          responses = await slskdGet(`/api/v0/searches/${searchId}/responses`)
        } catch (error: any) {
          logger.debug(`[slskd] could not read the responses of search ${searchId}: ${error?.message ?? error}`)
          continue
        }
        if (!Array.isArray(responses)) continue

        for (const resp of responses) {
          if (seenUsers.has(resp.username)) continue
          seenUsers.add(resp.username)
          if (results.length >= maxResponses) break

          const mapped = this._mapSearchResponse(resp)
          results.push(mapped)
          if (onResult) onResult(mapped)
        }

        try {
          const meta = await slskdGet(`/api/v0/searches/${searchId}`)
          if (meta.isComplete) break
        } catch (error: any) {
          logger.debug(`[slskd] could not read search ${searchId}'s progress, polling on: ${error?.message ?? error}`)
        }

        if (results.length >= maxResponses) break
      }
    } finally {
      slskdDelete(`/api/v0/searches/${searchId}`).catch((error: any) => {
        logger.debug(`[slskd] could not delete search ${searchId}: ${error?.message ?? error}`)
      })
    }
    return results
  }

  private _mapSearchResponse(resp: SlskdSearchResponse): FileSearchResponse {
    return {
      kind: 'fileSearchResponse' as const,
      username: resp.username,
      slotsFree: resp.hasFreeUploadSlot,
      avgSpeed: resp.uploadSpeed || 0,
      queueLength: resp.queueLength || 0,
      token: String(resp.token || ''),
      files: (resp.files || [])
        .filter((f) => !f.isLocked)
        .map((f) => {
          const attrs = new Map<FileAttribute, number>()
          const dur = f.length || 0
          const sz = f.size || 0
          if (dur > 0 && sz > 0) {
            attrs.set(0, Math.round((sz * 8) / (dur * 1000)))
          }
          if (dur) attrs.set(1, dur)
          if (f.sampleRate) attrs.set(4, f.sampleRate)
          if (f.bitDepth) attrs.set(5, f.bitDepth)
          const fname = f.filename || ''
          if (sz > 0) this._cacheFileSize(`${resp.username}\0${fname}`, sz)
          return {
            filename: fname,
            size: BigInt(sz),
            attrs,
          }
        }),
    }
  }

  async download(username: string, filename: string, _receivedBytes?: bigint | number): Promise<Download> {
    const stream = new PassThrough()
    const events = new EventEmitter() as SlskDownloadEventEmitter
    events.on('error', () => {})

    const dl: Download & { startedAt: number } = {
      status: 'requested' as const,
      username,
      filename,
      receivedBytes: BigInt(0),
      stream,
      events,
      // No peer to ask: queuePosition is set while polling
      requestQueuePosition: () => {},
      startedAt: Date.now(),
    }
    this.downloads.push(dl)

    dl.released = this._runDownload(dl, username, filename).catch((err) => {
      events.emit('error', err)
    })

    return dl
  }

  private async _runDownload(dl: Download & { startedAt: number }, username: string, filename: string): Promise<void> {
    const userEnc = encodeURIComponent(username)

    const cachedSize = this._fileSizeCache.get(`${username}\0${filename}`)
    const dlRequest = cachedSize ? { filename, size: cachedSize } : { filename }
    const refuse = (message: string) => {
      ;(dl as any).status = 'denied'
      dl.events.emit('error', new IntegrationError(message, 'soulseek', true))
    }

    // Time spent asking slskd counts toward the reply wait; time spent waiting for a turn does not.
    let asking = 0
    let request: QueueRequest
    let outcome: QueueOutcome | null
    for (;;) {
      const giveBack = await this._waitForTurn(dl)
      if (!giveBack) return
      if (dl.stream.destroyed) return giveBack()

      request = { username, filename }
      queueRequests.add(request)
      const askedAt = Date.now()
      const answered: Promise<QueueOutcome> = slskdPost(
        `/api/v0/transfers/downloads/${userEnc}`,
        [dlRequest],
        this._enqueueCapMs,
      ).then(
        (reply) => ({ reply }),
        (err) => ({ err }),
      )
      // slskd keeps its place until it answers, so Kima does too, even for a request its download gave up on.
      void answered.then(giveBack)
      outcome = await this._within(answered, this._enqueueWaitMs - asking)
      if (!outcome) {
        // The request stays open: whatever slskd writes when it answers is cancelled, with nobody watching.
        logger.warn(`[slskd] ${username} has not answered the request to queue ${filename}; waiting on in the background`)
        void this._settleLate(answered, request)
        refuse('slskd could not queue the download')
        return
      }
      if (!wasTurnedAway(outcome)) break

      logger.warn(`[slskd] slskd turned away the request to queue ${filename} from ${username} (HTTP 429)`)
      this._holdBack(dl, true)
      await this._endRequest(request, false)
      asking += Date.now() - askedAt + this._busyPauseMs
      if (asking >= this._enqueueWaitMs) {
        this._holdBack(dl, false)
        refuse('slskd was too busy to queue the download')
        return
      }
      await sleepUntilClosed(this._busyPauseMs, dl.stream)
      if (dl.stream.destroyed) return this._holdBack(dl, false)
    }
    if ('err' in outcome) {
      const err: any = outcome.err
      logger.warn(`[slskd] Could not queue ${filename} from ${username}: ${err?.message ?? err}`)
      refuse('slskd could not queue the download')
      await this._endRequest(request, !wroteNothing(outcome))
      return
    }

    const transferId = enqueuedId(outcome.reply, filename)
    if (!transferId) {
      const entries = (outcome.reply as { failed?: unknown } | null)?.failed
      const shown = JSON.stringify(entries ?? null).slice(0, 500)
      logger.warn(`[slskd] slskd would not queue ${filename} from ${username}: ${shown}`)
      refuse('slskd would not queue the download')
      await this._endRequest(request, !wroteNothing(outcome))
      return
    }

    heldTransfers.add(transferId)
    void this._endRequest(request, false)
    try {
      await this._followTransfer(dl, username, filename, transferId)
    } finally {
      heldTransfers.delete(transferId)
    }
  }

  private async _followTransfer(
    dl: Download & { startedAt: number },
    username: string,
    filename: string,
    transferId: string,
  ): Promise<void> {
    ;(dl as any).status = 'queued'

    for (let i = 0; i < this._maxPolls; i++) {
      await sleepUntilClosed(this._pollMs, dl.stream)
      if (dl.stream.destroyed) {
        await this._cancelTransfer(username, transferId)
        return
      }

      let transfers: SlskdTransferUserBlock[]
      try {
        transfers = await this._listTransfers()
      } catch (error: any) {
        logger.debug(`[slskd] could not list transfers while waiting on ${username}'s ${filename}: ${error?.message ?? error}`)
        continue
      }

      const file = this._findTransfer(transfers, username, transferId)
      if (!file) {
        // slskd writes the transfer before it answers, so an id it no longer lists was removed.
        logger.warn(`[slskd] ${username}'s transfer ${transferId} of ${filename} is no longer listed`)
        dl.events.emit('error', new IntegrationError('slskd no longer has the download', 'soulseek', true))
        return
      }

      ;(dl as any).totalBytes = BigInt(file.size || 0)
      dl.receivedBytes = BigInt(file.bytesTransferred || 0)
      // Exposed on the download object, as the P2P backend does
      if (typeof file.placeInQueue === 'number') {
        ;(dl as any).queuePosition = file.placeInQueue
      }

      const state = (file.state || '').toLowerCase()

      if (state.includes('completed') && state.includes('succeeded')) {
        ;(dl as any).status = 'downloading'
        await this._pipeCompletedFile(dl, filename)
        return
      }

      const ended = endedReason(state)
      if (ended) {
        logger.warn(`[slskd] ${username}'s transfer ${transferId} of ${filename} ended as "${file.state}"`)
        dl.events.emit('error', ended)
        return
      }

      if (state.includes('queued')) {
        ;(dl as any).status = 'queued'
        continue
      }

      if (state.includes('inprogress')) {
        ;(dl as any).status = 'downloading'
        dl.events.emit('progress', {
          receivedBytes: dl.receivedBytes,
          totalBytes: (dl as any).totalBytes ?? BigInt(0),
          progress:
            (dl as any).totalBytes > 0n
              ? Number((dl.receivedBytes * 100n) / (dl as any).totalBytes) / 100
              : 0,
        })
      }
    }

    dl.events.emit('error', new IntegrationError('slskd download polling timed out', 'soulseek', true))
    await this._cancelTransfer(username, transferId)
  }

  /** Takes a turn to ask; the download counts as held back from a 429 until it has its next turn. Null if closed. */
  private async _waitForTurn(dl: Download): Promise<(() => void) | null> {
    this._holdBack(dl, true)
    try {
      return await takeTurn(dl.stream)
    } finally {
      this._holdBack(dl, false)
    }
  }

  /** Tells the caller when the client starts or stops holding the download back, so its timeout runs while asking. */
  private _holdBack(dl: Download, waiting: boolean): void {
    if (!!dl.waitingForTurn === waiting) return
    dl.waitingForTurn = waiting
    dl.events.emit('turn', waiting)
  }

  /** The outcome of `answered` if it comes within `ms`, else null. */
  private _within(answered: Promise<QueueOutcome>, ms: number): Promise<QueueOutcome | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms)
      timer.unref()
      void answered.then((outcome) => {
        clearTimeout(timer)
        resolve(outcome)
      })
    })
  }

  /** Ends a queue request its download gave up on: a transfer it names is cancelled, else the file is swept. */
  private async _settleLate(answered: Promise<QueueOutcome>, request: QueueRequest): Promise<void> {
    try {
      const outcome = await answered
      const id = 'reply' in outcome ? enqueuedId(outcome.reply, request.filename) : null
      if (id) await this._cancelTransfer(request.username, id)
      await this._endRequest(request, !id && !wroteNothing(outcome))
    } catch (err: any) {
      logger.debug(`[slskd] settling a late queue request for ${request.filename} failed: ${err?.message ?? err}`)
      await this._endRequest(request, false)
    }
  }

  /**
   * Ends a queue request, then sweeps its file if the request went wrong (`sweepWanted`) or an earlier sweep stood
   * down for it. A sweep waits for the last unanswered request of the file. Never throws.
   */
  private async _endRequest(request: QueueRequest, sweepWanted: boolean): Promise<void> {
    queueRequests.delete(request)
    const key = `${request.username}\0${request.filename}`
    if (this._unanswered(request.username, request.filename)) {
      if (sweepWanted) owedSweeps.add(key)
      return
    }
    if (owedSweeps.delete(key) || sweepWanted) await this._sweep(request.username, request.filename)
  }

  private _unanswered(username: string, filename: string): boolean {
    return [...queueRequests].some((r) => r.username === username && r.filename === filename)
  }

  /**
   * Cancels each transfer of a file from its peer that no live download of this process follows, since a queue
   * request that went wrong may have left one. It stands down, owing the sweep, while a request for the file is
   * unanswered, as that one's transfer has no id held yet. Never throws.
   */
  private async _sweep(username: string, filename: string): Promise<void> {
    try {
      const transfers = await this._listTransfers()
      for (const f of this._filesOf(transfers, username)) {
        if (f.filename !== filename || (f.state || '').toLowerCase().includes('completed')) continue
        if (!f.id || heldTransfers.has(f.id)) continue
        if (this._unanswered(username, filename)) {
          owedSweeps.add(`${username}\0${filename}`)
          return
        }
        await this._cancelTransfer(username, f.id)
      }
    } catch (err: any) {
      logger.debug(`[slskd] sweeping ${username}'s ${filename} failed: ${err?.message ?? err}`)
    }
  }

  private async _listTransfers(): Promise<SlskdTransferUserBlock[]> {
    const transfers = await slskdGet('/api/v0/transfers/downloads')
    if (!Array.isArray(transfers)) throw new Error('the list was not an array')
    return transfers
  }

  private *_filesOf(transfers: SlskdTransferUserBlock[], username: string): Iterable<SlskdTransferFile> {
    for (const ub of transfers) {
      if (ub.username !== username) continue
      for (const dir of ub.directories || []) yield* dir.files || []
    }
  }

  /**
   * Cancels one transfer by its id, so a peer cannot send it after Kima gave up. slskd's DELETE leaves a transfer
   * that has completed alone and answers 204 for an id it does not know, so it needs no list read first. Never throws.
   */
  private async _cancelTransfer(username: string, id: string): Promise<void> {
    try {
      await slskdDelete(`/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}`)
    } catch (err: any) {
      logger.debug(`[slskd] cancelling ${username}'s transfer ${id} failed: ${err?.message ?? err}`)
    }
  }

  private _findTransfer(transfers: SlskdTransferUserBlock[], username: string, id: string): SlskdTransferFile | null {
    for (const f of this._filesOf(transfers, username)) {
      if (f.id === id) return f
    }
    return null
  }

  private async _pipeCompletedFile(dl: Download, filename: string): Promise<void> {
    const found = await findFinishedFile(SLSKD_DOWNLOADS, filename)

    if (!found.found) {
      let reason = 'slskd finished ' + filename + ' but it is not in the downloads folder'
      if (found.reason === 'outside') {
        logger.warn(`[slskd] ${dl.username} sent a file name outside the downloads folder: ${JSON.stringify(filename)}`)
        reason = 'Soulseek peer ' + dl.username + ' sent a file name outside the downloads folder'
      }
      dl.events.emit('error', new IntegrationError(reason, 'soulseek'))
      return
    }
    const filePath = found.path

    const stats = await fs.promises.stat(filePath)
    ;(dl as any).totalBytes = BigInt(stats.size)
    dl.receivedBytes = BigInt(0)

    // A download let go of while its file was being found is not read at all.
    if (dl.stream.destroyed) return
    const readStream = fs.createReadStream(filePath)
    // A download let go of mid-read closes its file too, and the run ends once the file is closed.
    const fileClosed = new Promise<void>((resolve) => readStream.once('close', () => resolve()))
    dl.stream.once('close', () => readStream.destroy())

    readStream.on('data', (chunk: any) => {
      dl.receivedBytes += BigInt(chunk.length)
    })

    readStream.on('error', (err: Error) => {
      dl.events.emit('error', err)
    })

    readStream.pipe(dl.stream)

    dl.stream.on('end', () => {
      ;(dl as any).status = 'complete'
      dl.receivedBytes = (dl as any).totalBytes
      dl.events.emit('complete', dl.receivedBytes)
    })
    await fileClosed
  }

  removeDownload(dl: Download): void {
    this.downloads = this.downloads.filter((d) => d !== dl)
  }

  destroy(): void {
    this.loggedIn = false
    this.server.conn.destroy()
    for (const dl of this.downloads) dl.stream.destroy()
    this.downloads = []
    this.removeAllListeners()
  }
}
