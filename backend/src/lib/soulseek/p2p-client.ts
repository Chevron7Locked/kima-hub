import crypto from 'crypto'
import EventEmitter from 'events'
import net from 'net'
import stream from 'stream'

import { logger } from '../../utils/logger'
import { IntegrationError } from '../../utils/errors'
import type TypedEventEmitter from 'typed-emitter'

import type { Address } from './common'
import type { Download, RequestedDownload, SlskDownloadEventEmitter } from './downloads'
import { makeDownloadStatusData } from './downloads'
import { PeerFaultError, peerFaultKind, peerFaultKindOfAll } from './errors'
import {
  acceptTransferRequest,
  canBeDenied,
  FileTransferReader,
  findAwaitingDownload,
  findDownloadForOffer,
  findPendingDownload,
} from './fileTransfer'
import type { SlskListenEvents } from './listen'
import { SlskListen } from './listen'
import { ConnectionType, TransferDirection, UserStatus } from './messages/common'
import type { FileSearchResponse, FromPeerMessage } from './messages/from/peer'
import type { PierceFirewall } from './messages/from/peer-init'
import type { FromServerMessage, GetPeerAddress, Login } from './messages/from/server'
import { toPeerMessage } from './messages/to/peer'
import { SlskPeer } from './peer'
import { SlskServer } from './server'

type ConnectToPeerRequest = Extract<FromServerMessage, { kind: 'connectToPeer' }>

const DEFAULT_LOGIN_TIMEOUT = 10 * 1000
const DEFAULT_SEARCH_TIMEOUT = 10 * 1000
const DEFAULT_GET_PEER_ADDRESS_TIMEOUT = 10 * 1000
const DEFAULT_GET_PEER_BY_USERNAME_TIMEOUT = 10 * 1000
const DEFAULT_CONNECT_TO_PEER_TIMEOUT = 10 * 1000

export type SlskClientEvents = {
  'server-error': (error: Error) => void
  'listen-error': (error: Error) => void
  'peer-error': (error: Error, peer: SlskPeer) => void
  'client-error': (error: unknown) => void
}

export type SlskPeersEvents = {
  message: (msg: FromPeerMessage, peer: SlskPeer) => void
}

export class SlskClient extends (EventEmitter as new () => TypedEventEmitter<SlskClientEvents>) {
  server: SlskServer
  listen: SlskListen
  peers: Map<string, SlskPeer>
  peerMessages: TypedEventEmitter<SlskPeersEvents>
  fileTransferConnections: net.Socket[]
  username: string | undefined
  loggedIn = false
  downloads: Download[]

  private listenPort: number
  // Peers the server asked us to connect to, not yet connected: not held, and a second ask is ignored.
  private connectingPeers = new Map<string, SlskPeer>()
  // The lookup in progress for each username, shared by every caller.
  private lookups = new Map<string, Promise<SlskPeer>>()
  private readonly DOWNLOAD_TTL = 5 * 60 * 1000 // 5 minutes
  private downloadCleanupInterval: NodeJS.Timeout | null = null

  constructor({
    serverAddress = {
      host: 'server.slsknet.org',
      port: 2242,
    },
    listenPort = 2234,
  }: { serverAddress?: Address; listenPort?: number } = {}) {
    super()
    this.listenPort = listenPort
    this.server = new SlskServer(serverAddress)
    this.listen = new SlskListen(listenPort)
    this.peers = new Map()
    this.peerMessages = new EventEmitter() as TypedEventEmitter<SlskPeersEvents>
    this.downloads = []
    this.fileTransferConnections = []

    this.wireServerHandlers()

    this.listen.on('error', (error) => this.emit('listen-error', error))

    this.listen.on('message', (msg, _address, socket) => {
      const handler = async () => {
        switch (msg.kind) {
          case 'peerInit': {
            // Reuse the inbound socket -- the peer already connected to us,
            // no need to open a new outbound connection
            this.adoptPeer(new SlskPeer(socket, msg.username))

            break
          }
        }
      }

      handler().catch((error) => {
        this.emit('client-error', error)
      })
    })

    this.wirePeerMessageHandlers()

    this.downloadCleanupInterval = setInterval(() => {
      this.cleanupStuckDownloads()
    }, 60000)
  }

  // Holds a peer under its username and forwards its messages and errors. When it closes it is
  // destroyed and, if it is still the one held, dropped, so a later connection from the same user
  // is accepted. A peer whose socket is already closed, or whose user already has a live peer held,
  // is destroyed and not held.
  private adoptPeer(peer: SlskPeer): boolean {
    const held = this.liveHeldPeer(peer.username)
    if (peer.conn.destroyed || (held && held !== peer)) {
      // A socket error that was already on its way must not go unhandled.
      peer.on('error', () => undefined)
      peer.destroy()
      return false
    }
    peer.once('close', () => {
      peer.destroy()
      if (this.peers.get(peer.username) === peer) this.peers.delete(peer.username)
    })
    peer.on('message', (msg) => this.peerMessages.emit('message', msg, peer))
    peer.on('error', (error) => this.emit('peer-error', error, peer))

    this.peers.set(peer.username, peer)
    return true
  }

  // The live peer held for a username. A held peer whose socket is destroyed is dropped.
  private liveHeldPeer(username: string): SlskPeer | undefined {
    const held = this.peers.get(username)
    if (held?.conn.destroyed) {
      this.peers.delete(username)
      return undefined
    }
    return held
  }

  private wireServerHandlers() {
    this.server.on('error', (error) => this.emit('server-error', error))

    this.server.on('message', (msg) => {
      const handler = () => {
        switch (msg.kind) {
          case 'login': {
            this.server.send('setWaitPort', { port: this.listenPort })
            this.server.send('sharedFoldersFiles', { dirs: 1, files: 1 })
            this.server.send('haveNoParents', { haveNoParents: true })
            this.server.send('setStatus', { status: UserStatus.Online })
            break
          }
          case 'possibleParents': {
            for (const parent of msg.parents) {
              this.server.send('searchParent', { host: parent.host })
            }
            break
          }
          case 'connectToPeer': {
            switch (msg.type) {
              case ConnectionType.PeerToPeer:
                this.connectPeerToPeer(msg)
                break
              case ConnectionType.FileTransfer:
                this.connectFileTransfer(msg)
                break
              case ConnectionType.Distributed:
                break
            }
          }
        }
      }

      try {
        handler()
      } catch (error) {
        this.emit('client-error', error)
      }
    })
  }

  // Tells the server we could not reach the peer that asked us to connect.
  private tellCantConnect(msg: ConnectToPeerRequest) {
    this.server.send('cantConnectToPeer', {
      token: msg.token,
      username: msg.username,
    })
  }

  private connectPeerToPeer(msg: ConnectToPeerRequest) {
    if (this.liveHeldPeer(msg.username) || this.connectingPeers.has(msg.username)) {
      return
    }

    const peer = new SlskPeer({ host: msg.host, port: msg.port }, msg.username)
    this.connectingPeers.set(msg.username, peer)

    const stopConnecting = () => {
      clearTimeout(connectTimeout)
      peer.off('error', onConnectFailed)
      peer.off('close', onClosedEarly)
      if (this.connectingPeers.get(msg.username) === peer) {
        this.connectingPeers.delete(msg.username)
      }
    }

    const giveUp = () => {
      stopConnecting()
      // A socket error that arrives after the peer is given up on is ignored.
      peer.on('error', () => undefined)
      peer.destroy()
      // Only a failed connect tells the server we cannot reach the peer.
      this.tellCantConnect(msg)
    }

    const onConnectFailed = (error: Error) => {
      giveUp()
      this.emit('peer-error', error, peer)
    }
    const onClosedEarly = giveUp
    const connectTimeout = setTimeout(giveUp, DEFAULT_CONNECT_TO_PEER_TIMEOUT)

    peer.on('error', onConnectFailed)
    peer.once('close', onClosedEarly)

    // The peer is held only once it has connected.
    peer.once('connect', () => {
      stopConnecting()
      if (!this.adoptPeer(peer)) return
      peer.send('pierceFirewall', { token: msg.token })
    })
  }

  private connectFileTransfer(msg: ConnectToPeerRequest) {
    const conn = net.createConnection({ host: msg.host, port: msg.port })

    this.fileTransferConnections.push(conn)

    // No download is tied to the connection until its token matches one, so no download's time limit reaches it:
    // one that has not matched in time, connected or not, is dropped.
    const tokenTimeout = setTimeout(() => conn.destroy(), DEFAULT_CONNECT_TO_PEER_TIMEOUT)

    const reader = new FileTransferReader({
      findDownload: (token) => {
        const found = findAwaitingDownload(this.downloads, msg.username, token)
        // A token after its download was let go of (cancelled, timed out) is routine; FileTransferReader ends the
        // connection, and the limit still drops it should the peer never close its side.
        if (!found) logger.debug(`[Soulseek] A file connection's token matches no download: ${JSON.stringify(msg)}`)
        else clearTimeout(tokenTimeout)
        return found
      },
      reply: (data) => conn.write(data),
      end: () => conn.end(),
      drop: () => conn.destroy(),
      settle: (done) => {
        this.downloads = this.downloads.filter((d) => d !== done)
      },
      pause: () => conn.pause(),
      resume: () => conn.resume(),
    })

    // A connection that fails before it connects tells the server once; one that connected never does.
    let connected = false
    let told = false
    const cannotReach = () => {
      if (connected || told) return
      told = true
      this.tellCantConnect(msg)
    }

    conn.on('error', (error) => {
      cannotReach()
      reader.fail(error)
    })
    conn.on('close', () => {
      clearTimeout(tokenTimeout)
      cannotReach()
      reader.close()
      this.fileTransferConnections = this.fileTransferConnections.filter((c) => c !== conn)
    })

    conn.once('connect', () => {
      connected = true
      conn.write(toPeerMessage.pierceFirewall({ token: msg.token }).getBuffer())
    })

    conn.on('data', (data) => reader.push(data))
  }

  private wirePeerMessageHandlers() {
    this.peerMessages.on('message', (msg, peer) => {
      const handler = () => {
        switch (msg.kind) {
          case 'transferRequest': {
            if (msg.direction === TransferDirection.Upload) {
              // A live request is preferred over a stale entry for the same file.
              const download = findDownloadForOffer(this.downloads, peer.username, msg.filename)

              // An offer after its download was let go of (cancelled, timed out) is routine: it is refused, so the
              // peer frees the upload slot it holds for it.
              if (!download) {
                logger.debug(`[Soulseek] Refused an offer with no download: ${msg.filename}`)
                peer.send('transferResponse', { token: msg.token, allowed: false, reason: 'Cancelled' })
                return
              }

              // A repeat offer for a transfer already under way is not answered.
              if (!acceptTransferRequest(download, { token: msg.token, size: msg.size })) return

              peer.send('transferResponse', {
                token: msg.token,
                allowed: true,
              })
            }

            break
          }
          case 'placeInQueueResponse': {
            const download = findPendingDownload(this.downloads, peer.username, msg.filename) as any

            if (!download) {
              // A queue place after the download settled is routine.
              logger.debug(`[Soulseek] No download found for ${JSON.stringify(msg)}`)
              return
            }

            if (download.status === 'requested') {
              download.status = 'queued'
              download.queuePosition = msg.place
              download.events.emit(
                'status',
                'queued',
                makeDownloadStatusData(download)
              )
            } else if (download.status === 'queued') {
              download.queuePosition = msg.place
            }

            break
          }
          case 'uploadDenied': {
            // A denial for a transfer the peer already allowed is stale and is ignored.
            const download = findPendingDownload(this.downloads, peer.username, msg.filename)

            if (download && canBeDenied(download)) {
              download.stream.destroy(new IntegrationError(`Upload denied: ${msg.reason}`, 'soulseek'))
              const denied = {
                ...download,
                status: 'denied' as const,
                reason: msg.reason,
              }
              download.events.emit('status', 'denied', makeDownloadStatusData(denied))
              this.downloads = this.downloads.filter((d) => d !== download)
            } else {
              logger.debug(`[Soulseek] Ignored a denial with no download that can take it: ${JSON.stringify(msg)}`)
            }
            break
          }
        }
      }

      try {
        handler()
      } catch (error) {
        this.emit('client-error', error)
      }
    })
  }

  async getPeerAddress(username: string, timeout = DEFAULT_GET_PEER_ADDRESS_TIMEOUT) {
    const result = await new Promise<GetPeerAddress>((resolve, reject) => {
      const timeout_ = setTimeout(() => {
        this.server.off('message', listener)
        reject(new PeerFaultError('getPeerAddress timed out', 'timeout'))
      }, timeout)

      const listener = (msg: FromServerMessage) => {
        if (msg.kind === 'getPeerAddress' && msg.username === username) {
          clearTimeout(timeout_)
          this.server.off('message', listener)
          // The server answers an offline user's address as 0.0.0.0.
          if (msg.host === '0.0.0.0') {
            reject(new PeerFaultError(`${username} is offline`, 'offline'))
            return
          }
          resolve(msg)
        }
      }

      this.server.on('message', listener)
      this.server.send('getPeerAddress', { username })
    })

    return result
  }

  async login(username: string, password: string, timeout = DEFAULT_LOGIN_TIMEOUT) {
    const loginResult = await new Promise<Login>((resolve, reject) => {
      const timeout_ = setTimeout(() => {
        this.server.off('message', listener)
        reject(new IntegrationError('Soulseek login timed out', 'soulseek', true))
      }, timeout)

      const listener = (msg: FromServerMessage) => {
        if (msg.kind === 'login') {
          clearTimeout(timeout_)
          this.server.off('message', listener)
          resolve(msg)
        }
      }

      this.server.on('message', listener)
      this.server.send('login', { username, password })
    })

    if (!loginResult.success) {
      throw new IntegrationError(`Soulseek login failed: ${loginResult.reason}`, 'soulseek')
    }

    this.username = username
    this.loggedIn = true
  }

  search(
    query: string,
    {
      timeout = DEFAULT_SEARCH_TIMEOUT,
      onResult,
      maxResponses = 50,
    }: {
      timeout?: number
      onResult?: (result: FileSearchResponse) => void
      maxResponses?: number
    } = {}
  ) {
    const token = getRandomToken()

    this.server.send('fileSearch', { token, query })

    const results: FileSearchResponse[] = []
    let settled = false

    const cleanup = () => {
      if (!settled) {
        settled = true
        this.peerMessages.off('message', listener)
      }
    }

    const listener = (msg: FromPeerMessage) => {
      if (settled) return
      if (msg.kind === 'fileSearchResponse' && msg.token === token) {
        onResult?.(msg)
        results.push(msg)
        // Stop accumulating after enough responses to prevent memory exhaustion
        if (results.length >= maxResponses) {
          cleanup()
          resolvePromise?.(results)
        }
      }
    }
    this.peerMessages.on('message', listener)

    let resolvePromise: ((value: FileSearchResponse[]) => void) | null = null
    return new Promise<FileSearchResponse[]>((resolve) => {
      resolvePromise = resolve
      setTimeout(() => {
        cleanup()
        resolve(results)
      }, timeout)
    })
  }

  async download(username: string, filename: string, receivedBytes?: bigint | number) {
    const peer = await this.getPeerByUsername(username)

    peer.send('queueUpload', { filename })

    const download: RequestedDownload & { startedAt: number } = {
      status: 'requested',
      username,
      filename,
      receivedBytes: BigInt(receivedBytes ?? 0),
      stream: new stream.PassThrough(),
      events: (() => {
        const e = new EventEmitter() as SlskDownloadEventEmitter;
        // Default error listener prevents an uncaughtException if the service-layer
        // listener has not attached yet when an asynchronous error fires.
        e.on('error', (err: any) => {
          logger.warn('[SOULSEEK] Download error (default listener):', err?.message ?? err);
        });
        return e;
      })(),
      requestQueuePosition: () => peer.send('placeInQueueRequest', { filename }),
      startedAt: Date.now(),
    }

    // Holds the stream's first error from creation: a destroy with an error and no listener is an
    // uncaught exception, and a denial can land before the consumer attaches its own listener.
    download.stream.on('error', (error) => {
      download.streamError ??= error
    })

    this.downloads.push(download)
    download.events.emit('status', 'requested', makeDownloadStatusData(download))

    peer.send('placeInQueueRequest', { filename })

    return download
  }

  /** Remove a specific download from the tracked downloads array.
   * Called by the service layer on timeout/error so that cleanupStuckDownloads()
   * does not redundantly find and re-log the same orphaned entry. */
  removeDownload(download: Download): void {
    this.downloads = this.downloads.filter((d) => d !== download)
  }

  private cleanupStuckDownloads(): void {
    const now = Date.now()
    const before = this.downloads.length

    this.downloads = this.downloads.filter((download) => {
      const downloadWithTime = download as RequestedDownload & { startedAt?: number }
      if (!downloadWithTime.startedAt) {
        return true
      }

      const age = now - downloadWithTime.startedAt
      if (age > this.DOWNLOAD_TTL) {
        try {
          // The error reaches a consumer still waiting on the stream (kept for one yet to listen).
          download.stream?.destroy(
            new IntegrationError(`Stuck download: unfinished after ${this.DOWNLOAD_TTL / 60000} minutes`, 'soulseek', true)
          )
        } catch {
          // Ignore cleanup errors
        }
        return false
      }
      return true
    })

    const cleaned = before - this.downloads.length
    if (cleaned > 0) {
      this.emit('client-error', new Error(`Cleaned up ${cleaned} stuck downloads`))
    }
  }

  // One connection attempt per user at a time: callers arriving meanwhile share its result.
  async getPeerByUsername(username: string, timeout = DEFAULT_GET_PEER_BY_USERNAME_TIMEOUT) {
    const existingPeer = this.liveHeldPeer(username)
    if (existingPeer) {
      return existingPeer
    }

    const pending = this.lookups.get(username)
    if (pending) return pending

    const lookup = this.connectToUser(username, timeout).finally(() => {
      this.lookups.delete(username)
    })
    this.lookups.set(username, lookup)
    return lookup
  }

  private async connectToUser(username: string, timeout: number) {
    const token = getRandomToken()

    const getByConnectToPeer = async () => {
      this.server.send('connectToPeer', {
        token,
        username,
        type: ConnectionType.PeerToPeer,
      })

      const { socket } = await new Promise<{
        msg: PierceFirewall
        socket: net.Socket
      }>((resolve, reject) => {
        const timeout_ = setTimeout(() => {
          this.listen.off('message', listener)
          reject(new PeerFaultError('getPeerByUsername timed out', 'timeout'))
        }, timeout)
        // The wait for the peer to reach us is not worth holding the process open once the other way has won.
        timeout_.unref()

        const listener: SlskListenEvents['message'] = (msg, _address, socket) => {
          if (msg.kind === 'pierceFirewall' && msg.token === token) {
            clearTimeout(timeout_)
            this.listen.off('message', listener)
            resolve({ msg, socket })
          }
        }

        this.listen.on('message', listener)
      })

      // Reuse the inbound socket
      const peer = new SlskPeer(socket, username)

      // Errors before the peer is held are expected; the race decides what happens to it.
      peer.on('error', () => undefined)
      peer.once('close', () => peer.destroy())

      return peer
    }

    const getByPeerInit = async () => {
      const peerAddress = await this.getPeerAddress(username, timeout)

      const peer = new SlskPeer(
        {
          host: peerAddress.host,
          port: peerAddress.port,
        },
        username
      )

      peer.on('error', () => undefined)
      peer.once('close', () => peer.destroy())

      await new Promise<void>((resolve, reject) => {
        const connectTimeout = setTimeout(() => {
          peer.destroy()
          reject(new PeerFaultError('getByPeerInit connect timed out', 'timeout'))
        }, timeout)

        peer.once('error', (error) => {
          clearTimeout(connectTimeout)
          peer.destroy()
          reject(error)
        })
        peer.once('connect', () => {
          clearTimeout(connectTimeout)
          if (this.username === undefined) {
            peer.destroy()
            reject(new Error('You are not logged in'))
            return
          }

          peer.send('peerInit', {
            username: this.username,
            type: ConnectionType.PeerToPeer,
            token,
          })

          resolve()
        })
      })

      return peer
    }

    const peerA = getByConnectToPeer()
    const peerB = getByPeerInit()

    // The peer that lost the race (or both, when the lookup fails) is closed so its socket does not leak.
    const cleanupLosers = (winner?: SlskPeer) => {
      for (const attempt of [peerA, peerB]) {
        attempt.then(
          (loser) => {
            if (loser !== winner) loser.destroy()
          },
          () => undefined
        )
      }
    }

    // An offline answer settles the lookup at once: no other way reaches a peer the server says is offline.
    const offline = peerB.then(
      () => new Promise<never>(() => undefined),
      (error) => (peerFaultKind(error) === 'offline' ? Promise.reject(error) : new Promise<never>(() => undefined))
    )

    let peer: SlskPeer
    try {
      peer = await Promise.race([Promise.any([peerA, peerB]), offline])
    } catch (error) {
      cleanupLosers()
      const kind = peerFaultKind(error) ?? peerFaultKindOfAll(error)
      if (kind) throw new PeerFaultError(`Could not connect to ${username}`, kind)
      throw new IntegrationError(`Could not connect to ${username}`, 'soulseek', true)
    }

    cleanupLosers(peer)

    if (!this.adoptPeer(peer)) {
      // Another connection to this user was held first, and is the one to use.
      const held = this.liveHeldPeer(username)
      if (held) return held
      throw new IntegrationError(`Could not connect to ${username}`, 'soulseek', true)
    }

    return peer
  }

  destroy() {
    if (this.downloadCleanupInterval) {
      clearInterval(this.downloadCleanupInterval)
      this.downloadCleanupInterval = null
    }
    this.server.destroy()
    this.listen.destroy()
    for (const peer of this.peers.values()) {
      peer.destroy()
    }
    this.peers.clear()
    for (const peer of this.connectingPeers.values()) {
      peer.destroy()
    }
    this.connectingPeers.clear()
    for (const fileTransferConnection of this.fileTransferConnections) {
      fileTransferConnection.destroy()
    }
    this.fileTransferConnections = []
    for (const download of this.downloads) {
      download.stream.destroy()
    }
    this.downloads = []
    this.peerMessages.removeAllListeners()
    this.removeAllListeners()
  }
}

const getRandomToken = () => crypto.randomBytes(4).toString('hex')
