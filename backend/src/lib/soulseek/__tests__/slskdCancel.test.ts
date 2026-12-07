/**
 * When Kima gives up on a download through slskd, it cancels that one transfer by its id with `remove=true`, the way
 * slskd's own web UI does, so a peer cannot send it later. The client runs against a fake slskd that answers only
 * slskd's real routes.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { SlskdClient, configureSlskd, peekSlskdConfig } from '../slskd-client'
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
    query: { remove: 'true' },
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

it("fails with slskd's reason and cancels nothing when the file is already in progress", async () => {
  fake.failedEntry = (f, m) => ({ filename: f, message: m })
  const first = await client.download(PEER, FILE)
  try {
    await listed()
    const id = fake.transfers[0].id

    const second = await client.download(PEER, FILE)
    const error = await errorOf(second)
    await second.released

    expect(error.message).toBe('slskd would not queue the download: Skipped: Already in progress')
    expect(second.status).toBe('denied')
    expect(deletes()).toEqual([])
    expect(fake.transfers.map((t) => t.id)).toEqual([id])
    expect(stateOf(id)).toBe('Queued, Remotely')
  } finally {
    first.stream.destroy()
    await first.released
  }
})

const SKIPPED = 'Skipped: Already in progress'
it.each([
  ['a bare string', (_f: string, m: string) => m, SKIPPED],
  ['a filename and message', (f: string, m: string) => ({ filename: f, message: m }), SKIPPED],
  ['a tuple', (f: string, m: string) => ({ item1: f, item2: m }), SKIPPED],
  ['an empty object', () => ({}), ''],
  ['a very long message', (_f: string, m: string) => ({ item2: m.repeat(100) }), SKIPPED.repeat(100).slice(0, 200)],
])("reads slskd's reason from a failed entry that is %s", async (_shape, failedEntry, reason) => {
  fake.failedEntry = failedEntry
  fake.transfers.push({ id: '1c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e', username: PEER, filename: FILE, size: 0,
    state: 'Queued, Remotely', bytesTransferred: 0 })
  const dl = await client.download(PEER, FILE)
  const error = await errorOf(dl)

  expect(error.message).toBe(reason ? `slskd would not queue the download: ${reason}` : 'slskd would not queue the download')
  expect(deletes()).toEqual([])
})

it('fails the download when the reply names no transfer for its file', async () => {
  fake.newId = () => ''
  const dl = await client.download(PEER, FILE)

  expect((await errorOf(dl)).message).toBe('slskd would not queue the download')
  await dl.released
  expect(deletes()).toEqual([])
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
  it('is waited on, with a limit past the 30 s Kima gives any other request, and the transfer it writes is followed', async () => {
    expect(SlskdClient.ENQUEUE_WAIT_MS).toBeGreaterThan(30_000)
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

  it('is given up on after the wait limit, reported as a failed request', async () => {
    const impatient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 150 })
    const release = fake.holdEnqueue()
    try {
      const dl = await impatient.download(PEER, FILE)
      const error = await errorOf(dl)
      await dl.released

      expect(error.message).toBe('slskd could not queue the download')
      expect(dl.status).toBe('denied')
    } finally {
      release()
      impatient.destroy()
    }
  })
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

it('sends no cancel when the transfer completed and succeeded after it was last polled', async () => {
  const dl = await client.download(PEER, FILE)
  await listed()
  fake.transfers[0].state = 'Completed, Succeeded'
  dl.stream.destroy()

  await settle()
  expect(deletes()).toEqual([])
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
