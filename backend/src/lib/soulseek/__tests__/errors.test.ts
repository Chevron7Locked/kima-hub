/** What a peer's failure was, read from its type or socket code, and which kind stands for several failures. */
import { PeerFaultError, peerFaultKind, peerFaultKindOfAll, socketFaultKind, isUnreachableCode } from '../errors'

const rejection = (...errors: unknown[]) => new AggregateError(errors)
const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
const timedOut = new PeerFaultError('getPeerByUsername timed out', 'timeout')
const offline = new PeerFaultError('peer is offline', 'offline')

describe('socketFaultKind', () => {
  it('maps a socket code of a broken connection to its kind, and anything else to nothing', () => {
    expect(socketFaultKind('ETIMEDOUT')).toBe('timeout')
    expect(socketFaultKind('EPIPE')).toBe('connection')
    expect(socketFaultKind('ENOENT')).toBeUndefined()
    expect(socketFaultKind('constructor')).toBeUndefined()
    expect(socketFaultKind(undefined)).toBeUndefined()
  })
})

describe('isUnreachableCode', () => {
  it('is true for a code of a broken connection or a name that did not resolve, and false for any other', () => {
    for (const code of ['ECONNREFUSED', 'EPIPE', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN']) {
      expect(isUnreachableCode(code)).toBe(true)
    }
    for (const code of ['ENOSPC', 'constructor', undefined, 7]) expect(isUnreachableCode(code)).toBe(false)
  })
})

describe('peerFaultKind', () => {
  it('reads a PeerFaultError by its kind and a socket error by its code', () => {
    expect(peerFaultKind(offline)).toBe('offline')
    expect(peerFaultKind(refused)).toBe('connection')
    expect(peerFaultKind(new Error('timed out'))).toBeUndefined()
  })
})

describe('peerFaultKindOfAll', () => {
  it('lets the most specific fault win: offline, then a refused connection, then a timeout', () => {
    expect(peerFaultKindOfAll(rejection(timedOut, refused))).toBe('connection')
    expect(peerFaultKindOfAll(rejection(refused, timedOut))).toBe('connection')
    expect(peerFaultKindOfAll(rejection(timedOut, offline, refused))).toBe('offline')
    expect(peerFaultKindOfAll(rejection(timedOut, timedOut))).toBe('timeout')
  })

  it('says nothing when any failure is not the peer\'s, or there is none', () => {
    expect(peerFaultKindOfAll(rejection(timedOut, new Error('not logged in')))).toBeUndefined()
    expect(peerFaultKindOfAll(rejection())).toBeUndefined()
    expect(peerFaultKindOfAll(undefined)).toBeUndefined()
  })
})
