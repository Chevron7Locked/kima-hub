/** A failure of a peer or of the connection to it: the peer did not answer in time, or its connection closed. The
 * client throws it for these, so a reader tells a peer's fault by its type, never by its message. */
export class PeerFaultError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PeerFaultError'
    Object.setPrototypeOf(this, PeerFaultError.prototype)
  }
}
