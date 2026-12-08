/**
 * When Kima gives up on a download through slskd, it cancels that one transfer by its id, so a peer cannot send it
 * later, and a queue request that goes wrong leaves nothing queued with nobody watching. The client runs against a
 * fake slskd that answers only slskd's real routes.
 */
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { SlskdClient, configureSlskd, peekSlskdConfig, DOWNLOAD_RETRY_TIMEOUT_MS } from '../slskd-client'
import { IntegrationError } from '../../../utils/errors'
import { peerFaultKind } from '../errors'
import { expectLog } from '../../../__tests__/helpers/expectedLogs'
import type { Download } from '../downloads'
import { startFakeSlskd, type FakeRequest, type FakeSlskd } from './fakeSlskd'

const PEER = 'some peer'
const FILE = 'Music\\Album\\01 song.flac'
const POLL_MS = 20

let fake: FakeSlskd
let saved: ReturnType<typeof peekSlskdConfig>
let client: SlskdClient

beforeAll(async () => {
  saved = peekSlskdConfig()
  fake = await startFakeSlskd()
})

afterAll(async () => {
  configureSlskd({ url: saved.url, apiKey: saved.apiKey, downloads: saved.downloads })
  await fake.close()
})

beforeEach(() => {
  fake.reset()
  configureSlskd({ url: fake.url(), apiKey: 'k', downloads: '/nowhere' })
  client = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10 })
})

afterEach(() => {
  client.destroy()
  expect(fake.unmatched).toEqual([])
})

const deletes = () => fake.requests.filter((r) => r.method === 'DELETE')
const isCancel = (r: FakeRequest) => r.method === 'DELETE' && r.path.startsWith('/api/v0/transfers/downloads/')
const isList = (r: FakeRequest) => r.method === 'GET' && r.path === '/api/v0/transfers/downloads'
const settle = () => new Promise((r) => setTimeout(r, POLL_MS * 8))
const listed = () => fake.waitForRequest(isList)
const stateOf = (id: string) => fake.transfers.find((t) => t.id === id)?.state

function cancelOf(id: string): Partial<FakeRequest> {
  return {
    method: 'DELETE',
    path: `/api/v0/transfers/downloads/${encodeURIComponent(PEER)}/${id}`,
    query: {},
  }
}

it('cancels a queued transfer by its id when the download is destroyed', async () => {
  const dl = await client.download(PEER, FILE)
  await listed()
  const id = fake.transfers[0].id
  dl.stream.destroy()

  expect(await fake.waitForRequest(isCancel)).toMatchObject(cancelOf(id))
  await settle()
  expect(deletes()).toHaveLength(1)
  expect(stateOf(id)).toBe('Completed, Cancelled')
})

async function until(ready: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !ready(); await new Promise((r) => setTimeout(r, 5))) {
    if (Date.now() > end) throw new Error('timed out waiting for the download')
  }
}
const errorOf = (dl: Download) => new Promise<Error>((resolve) => dl.events.once('error', resolve))

it('reports the failure and cancels nothing when slskd fails the queue request', async () => {
  fake.enqueueStatus = 500
  const dl = await client.download(PEER, FILE)
  const errors: Error[] = []
  dl.events.on('error', (e) => errors.push(e))
  await dl.released

  expect(fake.transfers).toEqual([])
  expect(deletes()).toEqual([])
  expect(errors.map((e) => e.message)).toEqual(['slskd could not queue the download'])
})

it('leaves another client\'s transfer alone when slskd refuses the queue request with a 4xx', async () => {
  expectLog('warn')
  fake.enqueueStatus = 400
  fake.transfers.push(orphan())
  const dl = await client.download(PEER, FILE)

  expect((await errorOf(dl)).message).toBe('slskd could not queue the download')
  await dl.released
  expect(deletes()).toEqual([])
  expect(stateOf(orphan().id)).toBe('Queued, Remotely')
})

it('follows the transfer slskd gave it, not another transfer of the same file', async () => {
  const other = { id: '7d2f6a0e-91c4-4b0a-8f55-0c9d1e2b3a44', username: PEER, filename: FILE, size: 10,
    state: 'InProgress', bytesTransferred: 5 }
  const dl = await client.download(PEER, FILE)
  await fake.waitForRequest((r) => r.method === 'POST')
  await until(() => dl.status === 'queued')
  const id = fake.transfers[0].id
  // Listed ahead of this download's own transfer, so a match by name would read it.
  fake.transfers.unshift(other)
  await listed()
  await settle()

  expect(dl.receivedBytes).toBe(0n)
  dl.stream.destroy()
  expect(await fake.waitForRequest(isCancel)).toMatchObject(cancelOf(id))
  await dl.released
  expect(deletes()).toHaveLength(1)
  expect(stateOf(id)).toBe('Completed, Cancelled')
  expect(stateOf(other.id)).toBe('InProgress')
})

const GUID_2 = '2c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e'
const GUID_3 = '3c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e'
const orphan = (over: Partial<FakeSlskd['transfers'][number]> = {}) => ({
  id: '1c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e',
  username: PEER,
  filename: FILE,
  size: 0,
  state: 'Queued, Remotely',
  bytesTransferred: 0,
  ...over,
})

it("fails with one fixed sentence, logging slskd's entry, when the file is already in progress", async () => {
  fake.failedEntry = (f, m) => ({ filename: f, message: m })
  const logged = expectLog('warn')
  const first = await client.download(PEER, FILE)
  try {
    await listed()
    const id = fake.transfers[0].id

    const second = await client.download(PEER, FILE)
    const error = await errorOf(second)
    await second.released

    expect(error.message).toBe('slskd would not queue the download')
    expect(second.status).toBe('denied')
    expect(logged.mock.calls.map((c) => String(c[0])).join('\n')).toContain('Skipped: Already in progress')
    expect(deletes()).toEqual([])
    expect(fake.transfers.map((t) => t.id)).toEqual([id])
    expect(stateOf(id)).toBe('Queued, Remotely')
  } finally {
    first.stream.destroy()
    await first.released
  }
})

it('puts none of slskd\'s text in the failure, whatever shape the failed entry has, and cancels nothing', async () => {
  fake.failedEntry = () => ({ item1: FILE, item2: 'Error: secret slskd text' })
  expectLog('warn')
  fake.transfers.push(orphan({ id: GUID_2 }), orphan({ state: 'Completed, Succeeded' }))
  const dl = await client.download(PEER, FILE)
  const error = await errorOf(dl)
  await dl.released

  expect(error.message).toBe('slskd would not queue the download')
  expect(deletes()).toEqual([])
  expect(stateOf(GUID_2)).toBe('Queued, Remotely')
})

it('fails the download when the reply names no transfer for its file, and sweeps what no download follows', async () => {
  fake.enqueueReply = { enqueued: [], failed: [] }
  const logged = expectLog('warn')
  fake.transfers.push(orphan({ id: GUID_2 }))
  const dl = await client.download(PEER, FILE)

  expect((await errorOf(dl)).message).toBe('slskd would not queue the download')
  await dl.released
  expect(deletes()).toEqual([expect.objectContaining(cancelOf(GUID_2))])
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('slskd would not queue'))
})

it('is released once slskd has cancelled its transfer, without waiting for the next poll', async () => {
  const slow = new SlskdClient({ pollMs: 5_000, maxPolls: 10 })
  try {
    const dl = await slow.download(PEER, FILE)
    await until(() => dl.status === 'queued')
    const id = fake.transfers[0].id
    const began = Date.now()

    dl.stream.destroy()
    await dl.released

    expect(stateOf(id)).toBe('Completed, Cancelled')
    expect(Date.now() - began).toBeLessThan(1_000)
  } finally {
    slow.destroy()
  }
})

describe('a queue request slskd has not answered', () => {
  it('is waited on, and the transfer it writes is followed', async () => {
    const release = fake.holdEnqueue()
    const dl = await client.download(PEER, FILE)
    await fake.waitForRequest((r) => r.method === 'POST')
    await settle()
    expect(dl.status).toBe('requested')

    release()
    await listed()
    expect(dl.status).toBe('queued')
    dl.stream.destroy()
    await dl.released
  })

  it('leaves no transfer queued when the download is let go of meanwhile: it is cancelled when the reply comes', async () => {
    const release = fake.holdEnqueue()
    const dl = await client.download(PEER, FILE)
    await fake.waitForRequest((r) => r.method === 'POST')
    let released = false
    void dl.released?.then(() => (released = true))

    dl.stream.destroy()
    await settle()
    expect(released).toBe(false)
    expect(fake.transfers).toEqual([])

    release()
    await dl.released
    const id = fake.transfers[0].id
    expect(deletes()).toEqual([expect.objectContaining(cancelOf(id))])
    expect(stateOf(id)).toBe('Completed, Cancelled')
  })

  it('is given up on after the wait limit, reported as a failed request, and the transfer it writes late is cancelled', async () => {
    expectLog('warn')
    const impatient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 150 })
    const release = fake.holdEnqueue()
    try {
      const dl = await impatient.download(PEER, FILE)
      const error = await errorOf(dl)
      await dl.released

      expect(error.message).toBe('slskd could not queue the download')
      expect(dl.status).toBe('denied')
      expect(deletes()).toEqual([])

      release()
      await until(() => fake.transfers.length > 0)
      const id = fake.transfers[0].id
      expect(await fake.waitForRequest(isCancel)).toMatchObject(cancelOf(id))
      await settle()
      expect(stateOf(id)).toBe('Completed, Cancelled')
      expect(deletes()).toHaveLength(1)
    } finally {
      release()
      impatient.destroy()
    }
  })

  it('leaves another client\'s transfer alone when its late reply is a failed entry', async () => {
    expectLog('warn')
    const impatient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 100 })
    fake.transfers.push(orphan())
    const release = fake.holdEnqueue()
    try {
      const dl = await impatient.download(PEER, FILE)
      await errorOf(dl)
      await dl.released
      release()
      await until(() => fake.requests.some((r) => r.method === 'POST'))
      await settle()
      await settle()

      expect(deletes()).toEqual([])
      expect(stateOf(orphan().id)).toBe('Queued, Remotely')
    } finally {
      release()
      impatient.destroy()
    }
  })

  it('is swept when it is never answered: a transfer of the file no live download follows is cancelled', async () => {
    expectLog('warn')
    const stuck = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 100, enqueueCapMs: 300 })
    const other = orphan({ id: GUID_2, filename: 'Music\\Album\\02 other.flac' })
    fake.transfers.push(
      orphan(),
      orphan({ id: GUID_3, username: 'another peer' }),
      orphan({ id: '4c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e', state: 'Completed, Succeeded' }),
      other,
    )
    const release = fake.holdEnqueue()
    try {
      const dl = await stuck.download(PEER, FILE)
      await errorOf(dl)
      await until(() => deletes().length > 0)
      await settle()

      expect(deletes()).toEqual([expect.objectContaining(cancelOf(orphan().id))])
      expect(stateOf(orphan().id)).toBe('Completed, Cancelled')
      expect(stateOf(GUID_3)).toBe('Queued, Remotely')
      expect(stateOf('4c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e')).toBe('Completed, Succeeded')
      expect(stateOf(other.id)).toBe('Queued, Remotely')
    } finally {
      fake.enqueueStatus = 500
      release()
      stuck.destroy()
    }
  })

  it('stands down while another request for the file is unanswered, then sweeps once it fails too', async () => {
    expectLog('warn')
    fake.enqueueStatus = 500
    fake.transfers.push(orphan())
    const release = fake.holdEnqueue()
    const first = await client.download(PEER, FILE)
    await fake.waitForRequest((r) => r.method === 'POST')
    const second = await client.download(PEER, FILE)
    await errorOf(second)
    await settle()
    expect(deletes()).toEqual([])

    release()
    await errorOf(first)
    await first.released
    expect(deletes()).toEqual([expect.objectContaining(cancelOf(orphan().id))])
  })

  it('still sweeps when the request it stood down for ends with a reply that needs none', async () => {
    expectLog('warn')
    fake.enqueueStatus = 500
    fake.transfers.push(orphan())
    const releaseFirst = fake.holdEnqueue()
    const first = await client.download(PEER, FILE)
    await fake.waitForRequest((r) => r.method === 'POST')
    const releaseSecond = fake.holdEnqueue()
    const second = await client.download(PEER, FILE)
    await until(() => fake.requests.filter((r) => r.method === 'POST').length === 2)

    releaseFirst()
    await errorOf(first)
    await first.released
    expect(deletes()).toEqual([])

    fake.enqueueStatus = 201
    releaseSecond()
    expect((await errorOf(second)).message).toBe('slskd would not queue the download')
    await second.released
    expect(deletes()).toEqual([expect.objectContaining(cancelOf(orphan().id))])
  })

  it('is kept open, by default, well past the 30 s Kima gives any other request', async () => {
    const spy = jest.spyOn(http, 'request')
    const defaults = new SlskdClient()
    try {
      const dl = await defaults.download(PEER, FILE)
      await fake.waitForRequest((r) => r.method === 'POST')
      const posts = spy.mock.calls.map((c) => c[0] as http.RequestOptions).filter((o) => o.method === 'POST')
      expect(posts).toHaveLength(1)
      expect(posts[0].timeout).toBeGreaterThan(30_000)
      dl.stream.destroy()
      await dl.released
    } finally {
      spy.mockRestore()
      defaults.destroy()
    }
  })

  it('is given up on inside the retry timeout of the caller that waits on the download', () => {
    const idle = new SlskdClient()
    const wait = (idle as unknown as { _enqueueWaitMs: number })._enqueueWaitMs
    idle.destroy()
    expect(wait).toBeGreaterThan(30_000)
    expect(wait).toBeLessThan(DOWNLOAD_RETRY_TIMEOUT_MS)
  })
})

it('sweeps the file when slskd answers the queue request with an error', async () => {
  expectLog('warn')
  fake.enqueueStatus = 500
  fake.transfers.push(orphan(), orphan({ id: GUID_2, username: 'another peer' }))
  const dl = await client.download(PEER, FILE)
  await errorOf(dl)
  await dl.released

  expect(deletes()).toEqual([expect.objectContaining(cancelOf(orphan().id))])
  expect(stateOf(GUID_2)).toBe('Queued, Remotely')
})

it('sweeps only the transfers no live download follows when the reply names no transfer', async () => {
  expectLog('warn')
  const first = await client.download(PEER, FILE)
  try {
    await listed()
    const mine = fake.transfers[0].id
    fake.transfers.push(orphan())
    fake.enqueueReply = { enqueued: [], failed: [] }

    const second = await client.download(PEER, FILE)
    await errorOf(second)
    await second.released

    expect(deletes()).toEqual([expect.objectContaining(cancelOf(orphan().id))])
    expect(stateOf(orphan().id)).toBe('Completed, Cancelled')
    expect(stateOf(mine)).toBe('Queued, Remotely')
  } finally {
    first.stream.destroy()
    await first.released
  }
})

it('fails at once, with a plain reason, when slskd no longer lists its transfer', async () => {
  expectLog('warn')
  const patient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10_000 })
  try {
    const dl = await patient.download(PEER, FILE)
    await until(() => dl.status === 'queued')
    await listed()
    const began = Date.now()
    fake.transfers = []

    expect((await errorOf(dl)).message).toBe('slskd no longer has the download')
    expect(Date.now() - began).toBeLessThan(1_000)
    await dl.released
    expect(deletes()).toEqual([])
  } finally {
    patient.destroy()
  }
})

it('cancels its transfer by id when polling reaches its cap', async () => {
  const dl = await client.download(PEER, FILE)
  const error = new Promise<Error>((resolve) => dl.events.on('error', resolve))
  await listed()
  const id = fake.transfers[0].id

  expect((await error).message).toBe('slskd download polling timed out')
  expect(await fake.waitForRequest(isCancel)).toMatchObject(cancelOf(id))
  expect(stateOf(id)).toBe('Completed, Cancelled')
})

it('cancels by id when the list it reads is not a list of transfers', async () => {
  const dl = await client.download(PEER, FILE)
  await until(() => dl.status === 'queued')
  const id = fake.transfers[0].id
  fake.listReply = () => ({ message: 'not a list' })

  dl.stream.destroy()
  await dl.released

  expect(stateOf(id)).toBe('Completed, Cancelled')
})

it('leaves a transfer that completed and succeeded after it was last polled as it is, as slskd does', async () => {
  const dl = await client.download(PEER, FILE)
  await listed()
  const id = fake.transfers[0].id
  fake.transfers[0].state = 'Completed, Succeeded'
  dl.stream.destroy()

  expect(await fake.waitForRequest(isCancel)).toMatchObject(cancelOf(id))
  await dl.released
  expect(stateOf(id)).toBe('Completed, Succeeded')
})

it('keeps the download outcome when the cancel fails', async () => {
  fake.newId = () => 'not-a-guid'
  const dl = await client.download(PEER, FILE)
  const error = new Promise<Error>((resolve) => dl.events.on('error', resolve))
  await listed()

  expect((await error).message).toBe('slskd download polling timed out')
  await fake.waitForRequest(isCancel)
})

it('sends no cancel for a transfer that completed and succeeded', async () => {
  fake.enqueueState = 'Completed, Succeeded'
  const dl = await client.download(PEER, FILE)
  await new Promise<Error>((resolve) => dl.events.on('error', resolve))

  await settle()
  expect(deletes()).toEqual([])
})

it('closes its finished file when let go of mid-read, and is released once the file is closed', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'slskd-read-'))
  fs.mkdirSync(path.join(folder, 'Album'))
  // Larger than a stream's buffers, so with no reader the file stays open mid-read.
  fs.writeFileSync(path.join(folder, 'Album', '01 song.flac'), Buffer.alloc(4 * 1024 * 1024, 1))
  configureSlskd({ url: fake.url(), apiKey: 'k', downloads: folder })
  const opened = jest.spyOn(fs, 'createReadStream')
  try {
    fake.enqueueState = 'Completed, Succeeded'
    const dl = await client.download(PEER, FILE)
    while (opened.mock.results.length === 0) await new Promise((r) => setTimeout(r, POLL_MS))
    const file = opened.mock.results[0].value as fs.ReadStream
    if (file.pending) await new Promise((r) => file.once('open', r))

    dl.stream.destroy()
    await dl.released

    expect(file.closed).toBe(true)
  } finally {
    opened.mockRestore()
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

it('does not open its finished file when let go of while the file is being found', async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'slskd-read-'))
  fs.mkdirSync(path.join(folder, 'Album'))
  fs.writeFileSync(path.join(folder, 'Album', '01 song.flac'), Buffer.alloc(1024, 1))
  configureSlskd({ url: fake.url(), apiKey: 'k', downloads: folder })
  let dl: Download | undefined
  const stat = fs.promises.stat
  const statSpy = jest.spyOn(fs.promises, 'stat').mockImplementation((async (...args: Parameters<typeof stat>) => {
    if (String(args[0]).endsWith('01 song.flac')) dl?.stream.destroy()
    return stat(...args)
  }) as typeof stat)
  const opened = jest.spyOn(fs, 'createReadStream')
  try {
    fake.enqueueState = 'Completed, Succeeded'
    dl = await client.download(PEER, FILE)
    while (statSpy.mock.calls.length === 0) await new Promise((r) => setTimeout(r, POLL_MS))
    await dl.released

    expect(opened).not.toHaveBeenCalled()
  } finally {
    opened.mockRestore()
    statSpy.mockRestore()
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

it.each([
  ['Completed, Rejected', 'The Soulseek peer refused the download'],
  ['Completed, Errored', 'slskd could not finish the download'],
  ['Completed, Cancelled', 'The download was cancelled in slskd'],
  ['Completed, Aborted', 'slskd stopped the download'],
  ['Completed', 'slskd stopped the download'],
])('fails a download slskd ended as "%s" with a plain reason, logging the state', async (state, reason) => {
  const logged = expectLog('warn')
  fake.enqueueState = state
  const dl = await client.download(PEER, FILE)

  const err = await errorOf(dl)
  expect(err).toBeInstanceOf(IntegrationError)
  expect(err.message).toBe(reason)
  expect(err.message).not.toContain(state)
  expect(logged).toHaveBeenCalledWith(expect.stringContaining(`"${state}"`))
})

it('fails a download slskd ended as timed out as a peer that took too long, logging the state', async () => {
  const logged = expectLog('warn')
  fake.enqueueState = 'Completed, TimedOut'
  const dl = await client.download(PEER, FILE)

  const err = await errorOf(dl)
  expect(peerFaultKind(err)).toBe('timeout')
  expect(err.message).not.toContain('TimedOut')
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('"Completed, TimedOut"'))
})

describe('across client instances', () => {
  let other: SlskdClient
  beforeEach(() => {
    other = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10 })
  })
  afterEach(() => other.destroy())

  it("leaves a transfer another client's live download follows alone when its own sweep runs", async () => {
    expectLog('warn')
    const first = await client.download(PEER, FILE)
    try {
      await until(() => first.status === 'queued')
      const mine = fake.transfers[0].id
      fake.enqueueStatus = 500

      const second = await other.download(PEER, FILE)
      await errorOf(second)
      await second.released

      expect(deletes()).toEqual([])
      expect(stateOf(mine)).toBe('Queued, Remotely')
    } finally {
      first.stream.destroy()
      await first.released
    }
  })

  it("stands down while another client's request for the file is unanswered, then sweeps what nobody follows", async () => {
    expectLog('warn')
    const release = fake.holdEnqueue()
    const first = await client.download(PEER, FILE)
    await fake.waitForRequest((r) => r.method === 'POST')
    fake.transfers.push(orphan())
    fake.enqueueStatus = 500
    try {
      const second = await other.download(PEER, FILE)
      await errorOf(second)
      await second.released
      await settle()
      expect(deletes()).toEqual([])

      // slskd wrote the first request's transfer before it answers.
      const mine = GUID_2
      fake.transfers.push(orphan({ id: mine }))
      fake.enqueueStatus = 201
      fake.enqueueReply = { enqueued: [{ filename: FILE, id: mine }], failed: [] }
      release()
      await until(() => first.status === 'queued')
      await until(() => stateOf(orphan().id) === 'Completed, Cancelled')

      expect(deletes()).toEqual([expect.objectContaining(cancelOf(orphan().id))])
      expect(stateOf(mine)).toBe('Queued, Remotely')
    } finally {
      release()
      first.stream.destroy()
      await first.released
    }
  })

  it("still cancels the transfer a destroyed client's late reply names", async () => {
    expectLog('warn')
    const impatient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 50 })
    const release = fake.holdEnqueue()
    try {
      const dl = await impatient.download(PEER, FILE)
      expect((await errorOf(dl)).message).toBe('slskd could not queue the download')
      impatient.destroy()

      release()
      await until(() => fake.transfers.length === 1 && stateOf(fake.transfers[0].id) === 'Completed, Cancelled')
      expect(deletes()).toEqual([expect.objectContaining(cancelOf(fake.transfers[0].id))])
    } finally {
      release()
      impatient.destroy()
    }
  })
})
