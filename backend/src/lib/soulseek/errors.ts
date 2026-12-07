/** What a peer's failure was: it did not answer in time, its connection broke, or the server says it is offline. */
export type PeerFaultKind = 'timeout' | 'connection' | 'offline'

/** A failure of a peer or of the connection to it. It carries its kind, so a reader tells a peer's fault and what
 * it was by its type, never by its message. */
export class PeerFaultError extends Error {
  constructor(
    message: string,
    readonly kind: PeerFaultKind
  ) {
    super(message)
    this.name = 'PeerFaultError'
    Object.setPrototypeOf(this, PeerFaultError.prototype)
  }
}

/** The kind each socket code of a broken connection to a peer stands for. */
const SOCKET_CODE_KINDS: Record<string, PeerFaultKind> = {
  ETIMEDOUT: 'timeout',
  ECONNRESET: 'connection',
  ECONNREFUSED: 'connection',
  ECONNABORTED: 'connection',
  EPIPE: 'connection',
  EHOSTUNREACH: 'connection',
  ENETUNREACH: 'connection',
}

/** The kind a socket error code stands for: nothing for any other code, and never an inherited property's. */
export function socketFaultKind(code: unknown): PeerFaultKind | undefined {
  return typeof code === 'string' && Object.hasOwn(SOCKET_CODE_KINDS, code) ? SOCKET_CODE_KINDS[code] : undefined
}

/** Every code that says the other end could not be reached: a failed connection, or a name that did not resolve. */
export const UNREACHABLE_CODES: readonly string[] = [...Object.keys(SOCKET_CODE_KINDS), 'ENOTFOUND', 'EAI_AGAIN']

/** Whether a code says the other end could not be reached. */
export function isUnreachableCode(code: unknown): boolean {
  return typeof code === 'string' && UNREACHABLE_CODES.includes(code)
}

/** The kind of a peer's fault: a `PeerFaultError`'s own, or a socket error's by its code. Else nothing. */
export function peerFaultKind(err: unknown): PeerFaultKind | undefined {
  if (err instanceof PeerFaultError) return err.kind
  // Not `instanceof Error`: a socket error from node itself can come from another realm.
  if (typeof err !== 'object' || err === null) return undefined
  return socketFaultKind((err as { code?: unknown }).code)
}

const KIND_ORDER: PeerFaultKind[] = ['offline', 'connection', 'timeout']

/** The kind that stands for what a `Promise.any` rejection collected, when every failure is a peer's fault: the most
 * specific one wins (offline, then a refused or broken connection, then a timeout, which only says nothing came).
 * Nothing when any failure is not the peer's. */
export function peerFaultKindOfAll(rejection: unknown): PeerFaultKind | undefined {
  const { errors } = (rejection ?? {}) as { errors?: unknown }
  if (!Array.isArray(errors) || errors.length === 0) return undefined
  const kinds = errors.map(peerFaultKind)
  if (kinds.some((kind) => kind === undefined)) return undefined
  return KIND_ORDER.find((kind) => kinds.includes(kind))
}
