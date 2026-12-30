import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'node:test'
import { episodeFileName, episodeKey, type FeedSetting, KEEP_ALL, offlineName, PodcastOffline, safeName } from './podcast-offline'

// The episodes kept on the SD card are the box's: one podcast on two tiles, or in the libraries of two users (5.1, several
// users), keeps what each of them keeps

const FEED = 'https://feed.example/a.xml'
const episodes = [1, 2, 3, 4].map((n) => ({ url: `https://cdn.example/folge-${n}.mp3`, title: `Folge ${n}` }))

let dir = ''
const kept = () => fs.readdirSync(dir).filter((n) => n !== 'index.json').sort()

function offline(feeds: () => Promise<FeedSetting[] | null>): PodcastOffline {
  return new PodcastOffline({
    dir,
    openRemote: async () => {
      throw new Error('no network in the test')
    },
    episodes: async () => episodes,
    feeds,
    changed: () => undefined,
  })
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-offline-'))
  // (all four on the card, none pinned)
  const files: Record<string, unknown> = {}
  for (const e of episodes) {
    const name = offlineName(e.url)
    fs.writeFileSync(path.join(dir, name), 'x')
    files[episodeKey(e.url)] = { name, url: e.url, feed: FEED, title: e.title, bytes: 1, at: 1, pinned: false }
  }
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ files }))
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

describe('podcast episodes on the SD card', () => {
  it('keeps what any library keeps: the newest one of one user, the newest three of another', async () => {
    const all = [
      { feed: FEED, keep: 1 },
      { feed: FEED, keep: 3 },
    ]
    await offline(async () => all).syncAll()
    assert.deepEqual(kept(), [1, 2, 3].map((n) => offlineName(`https://cdn.example/folge-${n}.mp3`)).sort())
  })

  it('a change of one tile (the app) keeps what another library keeps', async () => {
    const o = offline(async () => [
      { feed: FEED, keep: 1 },
      { feed: FEED, keep: 0, pick: 'oldest:1' },
      { feed: FEED, keep: 1, pick: 'oldest:1' },
    ])
    await o.syncFeed(FEED, 1)
    assert.deepEqual(kept(), [1, 4].map((n) => offlineName(`https://cdn.example/folge-${n}.mp3`)).sort())
  })

  it('deletes nothing while the libraries cannot be read', async () => {
    await offline(async () => null).syncFeed(FEED, 1)
    assert.equal(kept().length, 4)
  })

  it('a podcast in no library any more: its files go', async () => {
    await offline(async () => [{ feed: 'https://feed.example/other.xml', keep: 1 }]).syncAll()
    assert.deepEqual(kept(), [])
  })
})

describe('podcast episodes on the SD card: asked again while a round runs', () => {
  it('runs one more round right after instead of dropping the request', async () => {
    let rounds = 0
    let release: () => void = () => undefined
    const first = new Promise<void>((resolve) => {
      release = resolve
    })
    const o = offline(async () => {
      rounds++
      if (rounds === 1) await first
      return [{ feed: FEED, keep: 4 }]
    })
    const running = o.syncAll()
    await new Promise((resolve) => setTimeout(resolve, 5))
    // (a new episode found meanwhile: the request comes while the first round still runs)
    await o.syncAll()
    release()
    await running
    assert.equal(rounds, 2)
  })
})

// ---- the files lie in the library: other/<podcast>/<day> <title>.<ext> ----

describe('podcast episodes in the library folder "other"', () => {
  // (newest first, as a feed lists them)
  const dated = [4, 3, 2, 1].map((n) => ({ url: `https://cdn.example/folge-${n}.mp3`, title: `Folge ${n}`, published: Date.UTC(2026, 11, n) }))
  let media = ''

  function inLibrary(feeds: () => Promise<FeedSetting[] | null>, list = dated): PodcastOffline {
    return new PodcastOffline({
      dir,
      mediaDir: media,
      openRemote: async () => new Response(Buffer.from('audio'), { headers: { 'content-type': 'audio/mpeg', 'content-length': '5' } }),
      // (another podcast has episodes of its own)
      episodes: async (feed) => (feed === FEED ? list : list.map((e) => ({ ...e, url: e.url.replace('folge', 'b-folge') }))),
      feeds,
      changed: () => undefined,
    })
  }
  const idle = async (o: PodcastOffline) => {
    for (let i = 0; i < 200; i++) {
      const s = await o.status()
      if (!s.current && s.queued.length === 0) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }
  const tree = () => (fs.existsSync(media) ? fs.readdirSync(media).flatMap((d) => fs.readdirSync(path.join(media, d)).map((f) => `${d}/${f}`)).sort() : [])

  beforeEach(() => {
    media = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-media-'))
  })
  afterEach(() => fs.rmSync(media, { recursive: true, force: true }))

  it('a new episode goes into a folder of the podcast, named after its day and title', async () => {
    fs.rmSync(dir, { recursive: true, force: true })
    const o = inLibrary(async () => [{ feed: FEED, keep: 2, name: 'Die Drei ???: Der / Test' }])
    await o.syncFeed(FEED, 2, undefined, undefined, 'Die Drei ???: Der / Test')
    await idle(o)
    assert.deepEqual(tree(), ['Die Drei Der Test/2026-12-04 Folge 4.mp3', 'Die Drei Der Test/2026-12-03 Folge 3.mp3'].sort())
    const files = await o.list(FEED)
    assert.equal(files[episodeKey(dated[0].url)].path, 'Die Drei Der Test/2026-12-04 Folge 4.mp3')
  })

  it('"all episodes" keeps every one, and a podcast with the same name as another gets a number', async () => {
    fs.rmSync(dir, { recursive: true, force: true })
    const o = inLibrary(async () => [])
    await o.syncFeed(FEED, KEEP_ALL, undefined, undefined, 'Podcast')
    await idle(o)
    assert.equal(tree().length, 4)
    await o.syncFeed('https://feed.example/b.xml', 1, undefined, undefined, 'Podcast')
    await idle(o)
    assert.ok(tree().some((f) => f.startsWith('Podcast (2)/')), tree().join(', '))
  })

  it('the files kept before (by hash) move into the library at the next sync, by day and title', async () => {
    const o = inLibrary(async () => [{ feed: FEED, keep: 4, name: 'Mein Podcast' }])
    await o.syncAll()
    await idle(o)
    assert.deepEqual(tree(), [1, 2, 3, 4].map((n) => `Mein Podcast/2026-12-0${n} Folge ${n}.mp3`).sort())
    assert.deepEqual(kept(), [])
    const files = await o.list(FEED)
    assert.equal(Object.values(files).filter((f) => f.path).length, 4)
  })

  it('an episode that is deleted takes its folder along when it was the last one - not when there are files of your own', async () => {
    fs.rmSync(dir, { recursive: true, force: true })
    const o = inLibrary(async () => [])
    await o.syncFeed(FEED, 1, undefined, undefined, 'Solo')
    await idle(o)
    assert.deepEqual(tree(), ['Solo/2026-12-04 Folge 4.mp3'])
    fs.writeFileSync(path.join(media, 'Solo', 'mein-bild.jpg'), 'x')
    await o.remove(dated[0].url)
    assert.deepEqual(tree(), ['Solo/mein-bild.jpg'])
    fs.rmSync(path.join(media, 'Solo', 'mein-bild.jpg'))
  })

  it('the tidy-up leaves what is not ours in the folder: files of your own stay, half files of ours go', async () => {
    fs.rmSync(dir, { recursive: true, force: true })
    const o = inLibrary(async () => [{ feed: FEED, keep: 1, name: 'Tidy' }])
    await o.syncAll()
    await idle(o)
    fs.writeFileSync(path.join(media, 'Tidy', 'eigene-folge.mp3'), 'mine')
    fs.writeFileSync(path.join(media, 'Tidy', '.alt.mp3.part'), 'half')
    await o.syncAll()
    assert.deepEqual(tree(), ['Tidy/2026-12-04 Folge 4.mp3', 'Tidy/eigene-folge.mp3'])
    assert.deepEqual(fs.readdirSync(path.join(media, 'Tidy')).sort(), ['2026-12-04 Folge 4.mp3', 'eigene-folge.mp3'])
  })
})

describe('names of folders and files', () => {
  it('safeName: no signs a share dislikes, no dots at the ends, cut by bytes', () => {
    assert.equal(safeName('  Die drei ???: Folge 1 / Teil 2  '), 'Die drei Folge 1 Teil 2')
    assert.equal(safeName('..hidden.'), 'hidden')
    assert.equal(safeName(''), '')
    assert.ok(Buffer.byteLength(safeName('ä'.repeat(300), 100)) <= 100)
  })
  it('episodeFileName: the day first, the extension of the address', () => {
    assert.equal(episodeFileName('Folge 1', Date.UTC(2026, 0, 5), 'https://x.example/a.m4a?id=1'), '2026-01-05 Folge 1.m4a')
    assert.equal(episodeFileName('Folge 1', undefined, 'https://x.example/a'), 'Folge 1.mp3')
    assert.equal(episodeFileName('???', undefined, 'https://x.example/a.mp3'), 'Episode.mp3')
  })
})
