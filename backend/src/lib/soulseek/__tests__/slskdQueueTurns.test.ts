/**
 * slskd admits two queue requests at a time and answers a third 429 at once, with nothing queued. Kima sends at most
 * two at once from this process, across client instances, and a 429 that still comes back is waited out and asked
 * again. A 429 is never a reason to cancel: nothing was queued.
 */
import { SlskdClient, configureSlskd, peekSlskdConfig } from '../slskd-client'
import { expectLog } from '../../../__tests__/helpers/expectedLogs'
import type { Download } from '../downloads'
import { startFakeSlskd, type FakeSlskd } from './fakeSlskd'

// Every test here waits on real sockets and real poll timers through a turn-taking queue; those waits outrun
// Jest's 5-s default on a loaded host while the file passes alone (ticket 153).
jest.setTimeout(30_000)

const PEER = 'some peer'
const file = (n: number) => `Music\\Album\\0${n} song.flac`
const POLL_MS = 20

let fake: FakeSlskd
let saved: ReturnType<typeof peekSlskdConfig>
let client: SlskdClient
const others: SlskdClient[] = []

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
  client = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, busyPauseMs: 20 })
})

afterEach(() => {
  client.destroy()
  for (const other of others.splice(0)) other.destroy()
  expect(fake.unmatched).toEqual([])
})

const posts = () => fake.requests.filter((r) => r.method === 'POST')
const deletes = () => fake.requests.filter((r) => r.method === 'DELETE')
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const errorOf = (dl: Download) => new Promise<Error>((resolve) => dl.events.once('error', resolve))

async function until(ready: () => boolean, ms = 3000): Promise<void> {
  for (const end = Date.now() + ms; !ready(); await pause(5)) {
    if (Date.now() > end) throw new Error('timed out waiting')
  }
}

async function letGo(...downloads: Download[]): Promise<void> {
  for (const dl of downloads) dl.stream.destroy()
  await Promise.all(downloads.map((dl) => dl.released))
}

it('queues four downloads started together, two requests at a time', async () => {
  const releases = [fake.holdEnqueue(), fake.holdEnqueue()]
  const downloads = await Promise.all([1, 2, 3, 4].map((n) => client.download(PEER, file(n))))

  await until(() => posts().length === 2)
  await pause(POLL_MS * 5)
  expect(posts()).toHaveLength(2)

  releases.forEach((release) => release())
  await until(() => downloads.every((dl) => dl.status === 'queued'))
  expect(fake.transfers).toHaveLength(4)
  expect(fake.turnedAway).toEqual([])
  expect(deletes()).toEqual([])
  await letGo(...downloads)
})

it('keeps to two requests across client instances', async () => {
  const second = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10 })
  others.push(second)
  const releases = [fake.holdEnqueue(), fake.holdEnqueue()]
  const downloads = [
    await client.download(PEER, file(1)),
    await second.download(PEER, file(2)),
    await client.download(PEER, file(3)),
    await second.download(PEER, file(4)),
  ]

  await until(() => posts().length === 2)
  await pause(POLL_MS * 5)
  expect(posts()).toHaveLength(2)

  releases.forEach((release) => release())
  await until(() => downloads.every((dl) => dl.status === 'queued'))
  expect(fake.turnedAway).toEqual([])
  await letGo(...downloads)
})

it('does not count the wait for a turn toward the wait for the reply', async () => {
  const impatient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 300 })
  others.push(impatient)
  const releases = [fake.holdEnqueue(), fake.holdEnqueue()]
  const holding = [await client.download(PEER, file(1)), await client.download(PEER, file(2))]
  await until(() => posts().length === 2)

  const dl = await impatient.download(PEER, file(3))
  let error: Error | undefined
  dl.events.on('error', (e) => (error = e))
  await pause(600)
  expect(dl.status).toBe('requested')

  releases[0]()
  await until(() => dl.status === 'queued')
  expect(error).toBeUndefined()
  releases[1]()
  await letGo(dl, ...holding)
})

it('posts nothing for a download let go of before its turn', async () => {
  const releases = [fake.holdEnqueue(), fake.holdEnqueue()]
  const holding = [await client.download(PEER, file(1)), await client.download(PEER, file(2))]
  await until(() => posts().length === 2)

  const dl = await client.download(PEER, file(3))
  await pause(POLL_MS * 3)
  await letGo(dl)
  releases.forEach((release) => release())
  await until(() => holding.every((h) => h.status === 'queued'))
  await pause(POLL_MS * 3)

  expect(posts()).toHaveLength(2)
  expect(fake.transfers.map((t) => t.filename).sort()).toEqual([file(1), file(2)])
  await letGo(...holding)
})

it('gives its turn to the next download once a request is answered', async () => {
  const downloads = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => client.download(PEER, file(n))))

  await until(() => downloads.every((dl) => dl.status === 'queued'))
  expect(fake.transfers).toHaveLength(6)
  expect(fake.turnedAway).toEqual([])
  await letGo(...downloads)
})

it('keeps its place until slskd answers a request its download gave up on', async () => {
  expectLog('warn')
  const impatient = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 100 })
  others.push(impatient)
  const releases = [fake.holdEnqueue(), fake.holdEnqueue()]
  const first = await impatient.download(PEER, file(1))
  const second = await impatient.download(PEER, file(2))
  await Promise.all([errorOf(first), errorOf(second)])
  const dl = await client.download(PEER, file(3))
  await pause(POLL_MS * 5)
  expect(posts()).toHaveLength(2)

  releases.forEach((release) => release())
  await until(() => dl.status === 'queued')
  expect(fake.turnedAway).toEqual([])
  await until(() => deletes().length === 2)
  await letGo(dl)
})

it('says a download is waiting for its turn until it asks, and not once it is let go of', async () => {
  const releases = [fake.holdEnqueue(), fake.holdEnqueue()]
  const holding = [await client.download(PEER, file(1)), await client.download(PEER, file(2))]
  await until(() => posts().length === 2)
  const waiting = await client.download(PEER, file(3))
  const droppedWhileWaiting = await client.download(PEER, file(4))
  const turns: boolean[] = []
  waiting.events.on('turn', (w) => turns.push(w))
  const stopped: boolean[] = []
  droppedWhileWaiting.events.on('turn', (w) => stopped.push(w))
  expect(holding.map((h) => h.waitingForTurn)).toEqual([false, false])
  expect(waiting.waitingForTurn).toBe(true)

  await letGo(droppedWhileWaiting)
  expect(droppedWhileWaiting.waitingForTurn).toBe(false)
  expect(stopped).toEqual([false])
  expect(waiting.waitingForTurn).toBe(true)

  releases[0]()
  await until(() => waiting.waitingForTurn === false)
  expect(turns).toEqual([false])
  releases[1]()
  await until(() => waiting.status === 'queued')
  await letGo(waiting, ...holding)
})

describe('a 429 that comes back anyway', () => {
  it('is waited out and the queue request asked again, cancelling nothing', async () => {
    const logged = expectLog('warn')
    const release = fake.busyWith(2)
    const dl = await client.download(PEER, file(1))
    await until(() => fake.turnedAway.length >= 2)
    expect(deletes()).toEqual([])
    expect(fake.transfers).toEqual([])

    release()
    await until(() => dl.status === 'queued')
    expect(fake.transfers).toHaveLength(1)
    expect(deletes()).toEqual([])
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('429'))
    await letGo(dl)
  })

  it('fails the download with a plain reason once the reply wait is spent, cancelling nothing', async () => {
    expectLog('warn')
    const busy = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 200, busyPauseMs: 30 })
    others.push(busy)
    fake.busyWith(2)
    fake.transfers.push({ id: '1c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e', username: PEER, filename: file(1), size: 0,
      state: 'Queued, Remotely', bytesTransferred: 0 })
    const dl = await busy.download(PEER, file(1))
    const error = await errorOf(dl)
    await dl.released

    expect(error.message).toBe('slskd was too busy to queue the download')
    expect(dl.status).toBe('denied')
    expect((error as { retryable?: boolean }).retryable).toBe(true)
    expect(fake.turnedAway.length).toBeGreaterThanOrEqual(2)
    const asked = posts().length
    await pause(150)
    expect(posts()).toHaveLength(asked)
    expect(deletes()).toEqual([])
    expect(fake.transfers[0].state).toBe('Queued, Remotely')
  })

  it('keeps asking while others hold the places', async () => {
    expectLog('warn')
    fake.busyWith(1)
    const release = fake.holdEnqueue()
    const downloads = [await client.download(PEER, file(1)), await client.download(PEER, file(2))]
    await until(() => fake.turnedAway.length >= 1)
    expect(deletes()).toEqual([])

    release()
    await until(() => downloads.every((dl) => dl.status === 'queued'))
    expect(fake.transfers).toHaveLength(2)
    expect(deletes()).toEqual([])
    await letGo(...downloads)
  })

  it("holds a turned-away download back through slskd's answer and its pause, until it asks again", async () => {
    expectLog('warn')
    const slow = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, busyPauseMs: 200 })
    others.push(slow)
    fake.busyWith(1)
    const release = fake.holdEnqueue()
    const downloads = [await slow.download(PEER, file(1)), await slow.download(PEER, file(2))]
    await until(() => fake.turnedAway.length >= 1)
    await pause(60)
    expect(downloads.filter((dl) => dl.waitingForTurn)).toHaveLength(1)

    release()
    await until(() => downloads.every((dl) => dl.status === 'queued'))
    expect(downloads.map((dl) => dl.waitingForTurn)).toEqual([false, false])
    await letGo(...downloads)
  })

  it('stops holding a turned-away download back when it is let go of during the pause', async () => {
    expectLog('warn')
    const slow = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, busyPauseMs: 300 })
    others.push(slow)
    fake.busyWith(1)
    const release = fake.holdEnqueue()
    const downloads = [await slow.download(PEER, file(1)), await slow.download(PEER, file(2))]
    await until(() => fake.turnedAway.length >= 1)
    const waiting = downloads.find((dl) => dl.waitingForTurn)!
    const events: boolean[] = []
    waiting.events.on('turn', (w) => events.push(w))

    await letGo(waiting)
    await pause(20)
    expect(waiting.waitingForTurn).toBe(false)
    expect(events).toEqual([false])
    release()
    await letGo(...downloads.filter((dl) => dl !== waiting))
  })

  it('sweeps nothing for a 429 that comes after the download gave up on the request', async () => {
    const logged = expectLog('warn')
    const hasty = new SlskdClient({ pollMs: POLL_MS, maxPolls: 10, enqueueWaitMs: 30 })
    others.push(hasty)
    fake.answerAfterMs = 120
    fake.busyWith(2)
    fake.transfers.push({ id: '1c3e5a7b-2d4f-4a6c-8e0a-2b4d6f8a0c1e', username: PEER, filename: file(1), size: 0,
      state: 'Queued, Remotely', bytesTransferred: 0 })
    const dl = await hasty.download(PEER, file(1))
    await errorOf(dl)
    await until(() => fake.turnedAway.length === 1)
    await pause(250)

    expect(logged).toHaveBeenCalledWith(expect.stringContaining('has not answered'))
    expect(deletes()).toEqual([])
    expect(fake.transfers[0].state).toBe('Queued, Remotely')
  })

  it('stops asking when the download is let go of meanwhile', async () => {
    expectLog('warn')
    fake.busyWith(2)
    const dl = await client.download(PEER, file(1))
    await until(() => fake.turnedAway.length >= 1)
    await letGo(dl)
    const asked = posts().length
    await pause(150)

    expect(posts()).toHaveLength(asked)
    expect(deletes()).toEqual([])
  })

  it('is no other 4xx: a refusal slskd gives for the request itself fails at once, asked once', async () => {
    expectLog('warn')
    fake.enqueueStatus = 400
    const dl = await client.download(PEER, file(1))
    const error = await errorOf(dl)
    await dl.released

    expect(error.message).toBe('slskd could not queue the download')
    expect(posts()).toHaveLength(1)
    expect(deletes()).toEqual([])
  })
})
