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

it('cancels what slskd queued when its reply to the queue request fails, and reports the failure', async () => {
  fake.enqueueStatus = 500
  const dl = await client.download(PEER, FILE)
  const errors: Error[] = []
  dl.events.on('error', (e) => errors.push(e))
  await dl.released
  const id = fake.transfers[0].id

  expect(deletes()).toEqual([expect.objectContaining(cancelOf(id))])
  expect(stateOf(id)).toBe('Completed, Cancelled')
  expect(errors.map((e) => e.message)).toEqual(['slskd could not queue the download'])
})

it('leaves a live transfer of the same file alone when another download of it fails to queue', async () => {
  const first = await client.download(PEER, FILE)
  try {
    await listed()
    const id = fake.transfers[0].id
    fake.enqueueStatus = 409

    const second = await client.download(PEER, FILE)
    await second.released

    expect(deletes()).toEqual([])
    expect(stateOf(id)).toBe('Queued, Remotely')
  } finally {
    first.stream.destroy()
    await first.released
  }
})

it('cancels what slskd queued when two downloads of the same file both fail to queue', async () => {
  fake.enqueueStatus = 500
  const first = await client.download(PEER, FILE)
  const second = await client.download(PEER, FILE)
  await Promise.all([first.released, second.released])
  const id = fake.transfers[0].id

  expect(deletes()).toEqual([expect.objectContaining(cancelOf(id))])
  expect(stateOf(id)).toBe('Completed, Cancelled')
})

it('cancels what slskd queued when the only other download of the file has already ended', async () => {
  const first = await client.download(PEER, FILE)
  await listed()
  fake.transfers[0].state = 'Completed, Errored'
  await first.released
  fake.enqueueStatus = 500

  const second = await client.download(PEER, FILE)
  await second.released
  const id = fake.transfers[0].id

  expect(deletes()).toEqual([expect.objectContaining(cancelOf(id))])
  expect(stateOf(id)).toBe('Completed, Cancelled')
})

it('is released once slskd has cancelled its transfer, without waiting for the next poll', async () => {
  const slow = new SlskdClient({ pollMs: 5_000, maxPolls: 10 })
  try {
    fake.enqueueState = null
    const dl = await slow.download(PEER, FILE)
    await fake.waitForRequest((r) => r.method === 'POST')
    const id = '0b6c8f9e-2a41-4d7e-9c35-5e1d2f3a4b6c'
    fake.transfers.push({ id, username: PEER, filename: FILE, size: 0, state: 'Queued, Remotely', bytesTransferred: 0 })
    const began = Date.now()

    dl.stream.destroy()
    await dl.released

    expect(stateOf(id)).toBe('Completed, Cancelled')
    expect(Date.now() - began).toBeLessThan(1_000)
  } finally {
    slow.destroy()
  }
})

it('looks the transfer up once and cancels it by id when destroyed before it was listed', async () => {
  fake.enqueueState = null
  const dl = await client.download(PEER, FILE)
  await fake.waitForRequest((r) => r.method === 'POST')
  dl.stream.destroy()
  const before = fake.requests.length
  fake.transfers.push({ id: '6f1c1a52-0d55-4b8e-9a43-3b0f0a1d2e7c', username: PEER, filename: FILE, size: 0,
    state: 'Queued, Remotely', bytesTransferred: 0 })

  expect(await fake.waitForRequest(isCancel)).toMatchObject(cancelOf('6f1c1a52-0d55-4b8e-9a43-3b0f0a1d2e7c'))
  const lists = fake.requests.slice(before).filter(isList)
  expect(lists).toHaveLength(1)
})

it('sends no cancel when destroyed before the transfer was listed and it never shows', async () => {
  fake.enqueueState = null
  const dl = await client.download(PEER, FILE)
  await fake.waitForRequest((r) => r.method === 'POST')
  dl.stream.destroy()

  await settle()
  expect(deletes()).toEqual([])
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

it('sends no cancel when the transfer completed and succeeded after it was last polled', async () => {
  const dl = await client.download(PEER, FILE)
  await listed()
  fake.transfers[0].state = 'Completed, Succeeded'
  dl.stream.destroy()

  await settle()
  expect(deletes()).toEqual([])
})

it('keeps the download outcome when the cancel fails', async () => {
  const dl = await client.download(PEER, FILE)
  const error = new Promise<Error>((resolve) => dl.events.on('error', resolve))
  await listed()
  fake.transfers[0].id = 'not-a-guid'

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
