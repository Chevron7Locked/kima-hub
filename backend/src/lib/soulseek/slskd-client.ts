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
      res.on('data', (chunk: string) => (data += chunk))
      res.on('end', () => {
        if (res.statusCode! >= 400) {
          logger.warn(`[slskd] ${method} ${urlPath} answered ${res.statusCode}: ${data.slice(0, 200)}`)
          const retryable = res.statusCode! >= 500
          reject(new IntegrationError(`slskd answered with an error (HTTP ${res.statusCode})`, 'soulseek', retryable))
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

/** Why slskd left `filename` out of `enqueued`, in slskd's words when its `failed` entry has them, else ''. */
function failedReason(reply: unknown, filename: string): string {
  const failed = (reply as { failed?: unknown } | null)?.failed
  const entries = Array.isArray(failed) ? failed : []
  const entry = entries.find((e) => e?.filename === filename || e?.item1 === filename) ?? entries[0]
  const message = typeof entry === 'string' ? entry : (entry?.message ?? entry?.item2)
  return typeof message === 'string' && message.trim() ? message.trim().slice(0, 200) : ''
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
   * How long a queue request is waited on: past slskd's connect timeout (10 s in its example config; it connects to
   * the peer before it writes the transfer and answers), inside the 60 s the caller gives a retried download.
   */
  static readonly ENQUEUE_WAIT_MS = 50_000
  private readonly _pollMs: number
  private readonly _maxPolls: number
  private readonly _enqueueWaitMs: number

  /**
   * A download's transfer is polled every `pollMs` and given up on after `maxPolls` polls; its queue request is
   * waited on for `enqueueWaitMs`.
   */
  constructor({ pollMs = SlskdClient.POLL_MS, maxPolls = SlskdClient.MAX_POLLS, enqueueWaitMs = SlskdClient.ENQUEUE_WAIT_MS } = {}) {
    super()
    this._pollMs = pollMs
    this._maxPolls = maxPolls
    this._enqueueWaitMs = enqueueWaitMs
    this.server = { conn: new FakeServerConn() }
    this._initConnection()
  }

  private async _initConnection(): Promise<void> {
    try {
      const app = await slskdGet('/api/v0/application')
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
    let reply: unknown
    try {
      reply = await slskdPost(`/api/v0/transfers/downloads/${userEnc}`, [dlRequest], this._enqueueWaitMs)
    } catch (err: any) {
      // No reply means no transfer id, so nothing is cancelled here. A transfer slskd writes after the wait ran out
      // is not followed.
      logger.warn(`[slskd] Could not queue ${filename} from ${username}: ${err?.message ?? err}`)
      refuse('slskd could not queue the download')
      return
    }

    const transferId = enqueuedId(reply, filename)
    if (!transferId) {
      const reason = failedReason(reply, filename)
      const suffix = reason ? `: ${reason}` : ''
      logger.warn(`[slskd] slskd would not queue ${filename} from ${username}${suffix}`)
      refuse(`slskd would not queue the download${suffix}`)
      return
    }

    ;(dl as any).status = 'queued'

    for (let i = 0; i < this._maxPolls; i++) {
      await sleepUntilClosed(this._pollMs, dl.stream)
      if (dl.stream.destroyed) {
        await this._cancelTransfer(username, transferId)
        return
      }

      let transfers: SlskdTransferUserBlock[]
      try {
        transfers = await slskdGet('/api/v0/transfers/downloads')
      } catch (error: any) {
        logger.debug(`[slskd] could not list transfers while waiting on ${username}'s ${filename}: ${error?.message ?? error}`)
        continue
      }

      const file = this._findTransfer(transfers, username, transferId)
      if (!file) continue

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

      if (
        state.includes('completed') ||
        state.includes('failed') ||
        state.includes('cancelled') ||
        state.includes('timedout') ||
        state.includes('errored')
      ) {
        dl.events.emit('error', new IntegrationError('slskd download ' + file.state, 'soulseek'))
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

  /**
   * Cancels one transfer by its id with `remove=true`, as slskd's web UI does, so a peer cannot send it after Kima gave
   * up. The list is read once: a transfer it does not show (null) or shows completed is left alone, and when the read
   * fails (undefined) the id is still cancelled. Never throws.
   */
  private async _cancelTransfer(username: string, id: string): Promise<void> {
    try {
      let file: SlskdTransferFile | null | undefined
      try {
        const transfers = await slskdGet('/api/v0/transfers/downloads')
        if (!Array.isArray(transfers)) throw new Error('the list was not an array')
        file = this._findTransfer(transfers, username, id)
      } catch (err: any) {
        logger.debug(`[slskd] could not list transfers to cancel ${username}'s transfer ${id}: ${err?.message ?? err}`)
      }
      if (file === null || (file && (file.state || '').toLowerCase().includes('completed'))) return
      const path = `/api/v0/transfers/downloads/${encodeURIComponent(username)}/${encodeURIComponent(id)}`
      await slskdDelete(`${path}?remove=true`)
    } catch (err: any) {
      logger.debug(`[slskd] cancelling ${username}'s transfer ${id} failed: ${err?.message ?? err}`)
    }
  }

  private _findTransfer(transfers: SlskdTransferUserBlock[], username: string, id: string): SlskdTransferFile | null {
    if (!Array.isArray(transfers)) return null
    for (const ub of transfers) {
      if (ub.username !== username) continue
      for (const dir of ub.directories || []) {
        for (const f of dir.files || []) {
          if (f.id === id) return f
        }
      }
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
