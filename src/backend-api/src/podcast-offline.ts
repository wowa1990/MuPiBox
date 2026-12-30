import crypto from 'node:crypto'
import { createWriteStream, existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, stat, statfs, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { pickEpisodes } from './episode-pick'

/**
 * Podcast episodes kept on the SD card, to be heard without internet (in the car, on holiday) - for any podcast,
 * the ARD Sounds shows among them.
 *
 * Per podcast (its library entry, field "offline"): the newest N episodes are kept (of the ones chosen for the box,
 * field "episodePick", see episode-pick.ts), the next ones come as they appear and the ones that drop out of the
 * newest N go again. Single episodes can be kept as well ("pinned"); those
 * stay until they are deleted. All of a podcast's files go when the podcast leaves the library.
 *
 * Where the files lie: in the local library, in the folder "other" - one folder per podcast, named after it, the files named
 * after their date and title ("other/<podcast>/2026-12-20 <title>.mp3"; deps.mediaDir). So they are in the library like any
 * album of the box, and can be seen and taken away over the share. Before, they lay in this folder (deps.dir) named after the
 * SHA-1 of the episode's key (<sha1>.<ext>, see episodeKey); those are moved over at the next sync - and are still found
 * there. The player looks for a file by the address it is given (index.json, backend-player offlineEpisodeFile) and plays it
 * when there is one - with or without network, and resume keeps working with the address. index.json (always in deps.dir)
 * holds what the app shows (podcast, title, size, pinned, where the file lies), by key.
 *
 * One download at a time; each is written to a .part file and renamed when complete, and never fills the card
 * beyond a reserve.
 *
 * Rights: an episode is only kept when its source releases it for download. A podcast feed is meant to be downloaded
 * (its enclosure); an ARD show (ard-sounds.ts) names per episode whether the ARD allows it (allowDownload with a
 * downloadUrl) - without that it is only streamed, its stream address is never saved instead. An episode with an
 * end of its time online (the ARD's endDate) is deleted then, a pinned one too.
 */

export const OFFLINE_EXTENSIONS = ['.mp3', '.m4a', '.mp4', '.aac', '.ogg', '.opus']
const RESERVE_BYTES = 1024 * 1024 * 1024
const MAX_FILE_BYTES = 1024 * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = 60 * 60 * 1000
/** The setting "all episodes": no number is as high - the card's reserve is the only limit */
export const KEEP_ALL = 9999
export const MAX_KEEP = KEEP_ALL

export interface OfflineFile {
  /** the file's name - in the folder of `path`, else (before the move into the library) in deps.dir */
  name: string
  /** where the file lies below deps.mediaDir ("<podcast>/<name>"); none: it still lies in deps.dir */
  path?: string
  /** the episode's address as the feed named it last */
  url: string
  feed: string
  title: string
  bytes: number
  at: number
  pinned: boolean
  /** when it has to go (the end of its time online, ms), if its source names one */
  until?: number
}

/** An episode as the feed names it */
export interface OfflineEpisode {
  url: string
  title: string
  /**
   * Where it may be downloaded: undefined = from its own address (a podcast feed); a string = from there (the ARD's
   * downloadUrl); null = not at all (the ARD does not release it - streaming only)
   */
  download?: string | null
  /** the end of its time online (ms), if any */
  until?: number | null
  /** when it appeared (ms), if the feed says: its file is named after the day */
  published?: number
}

interface Job {
  url: string
  /** the address that is downloaded (the episode's own, or the ARD's download address) */
  source: string
  feed: string
  title: string
  pinned: boolean
  until?: number
  /** the podcast's name (its folder), and when the episode appeared (its file's name) */
  podcast?: string
  published?: number
}

/** Whether an episode may be kept on the card now */
export const mayKeep = (e: OfflineEpisode, now = Date.now()) => e.download !== null && !(e.until && e.until <= now)

/** A podcast of a library: how many of its newest episodes to keep and its choice of episodes */
export interface FeedSetting {
  feed: string
  keep: number
  pick?: string
  /** the podcast's name as the library shows it: the folder its files go to */
  name?: string
}

export interface OfflineDeps {
  /** index.json lies here - and the files that were kept here before they came into the library */
  dir: string
  /** The library folder "other": the files go to <podcast>/<date> <title>.<ext> below it. None: they stay in dir, named by hash */
  mediaDir?: string
  /** A GET of an address the box did not choose, checked on every hop (server.ts, openRemote) */
  openRemote: (url: string, signal: AbortSignal) => Promise<Response>
  /** A podcast's episodes, newest first (from the feed cache), or null when it cannot be read now */
  episodes: (feed: string) => Promise<OfflineEpisode[] | null>
  /**
   * Every podcast of every library (each user's), how many of its newest episodes to keep and its choice of episodes, or null when
   * the library cannot be read now (then nothing is removed: an empty list would mean "no podcast any more" and
   * delete every file)
   */
  feeds: () => Promise<FeedSetting[] | null>
  /** Something was added or removed (the display reads its lists again) */
  changed: () => void
}

/**
 * What stays the same of an episode's address from one fetch of the feed to the next. Some podcast hosts put values
 * for statistics or ads into the query of the MP3 address, new at every fetch: the position, the file on the card
 * and resume went with the address and were lost. When the path names the audio file itself, the query (and the
 * scheme) is left out; an address like ".../download.php?id=123" is kept whole - there the query names the episode.
 * The player works it out the same way (backend-player, episodeKey).
 */
export function episodeKey(url: string): string {
  try {
    const u = new URL(url)
    if (/\.(mp3|m4a|mp4|aac|ogg|oga|opus|wav|flac)$/i.test(u.pathname)) return `${u.host.toLowerCase()}${u.pathname}`
  } catch {
    // no URL: as it is
  }
  return url
}

const extensionOf = (url: string) => {
  let ext = '.mp3'
  try {
    const e = path.extname(new URL(url).pathname).toLowerCase()
    if (OFFLINE_EXTENSIONS.includes(e)) ext = e
  } catch {
    // no URL: .mp3
  }
  return ext
}

export const offlineName = (url: string) => `${crypto.createHash('sha1').update(episodeKey(url)).digest('hex')}${extensionOf(url)}`

/** A text as a name of a file or folder: no signs a share or a file system dislikes, no dot at the start or end, at most `bytes` long */
export function safeName(text: string | undefined, bytes = 100): string {
  let out = (text ?? '')
    .normalize('NFC')
    // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is taken out
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
  while (Buffer.byteLength(out) > bytes) out = Array.from(out).slice(0, -1).join('')
  return out.replace(/[. ]+$/, '').trim()
}

const dayOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** The name of an episode's file: "<day> <title>.<ext>" (the day first: the library sorts by name, so the albums keep their order) */
export function episodeFileName(title: string, published: number | undefined, url: string): string {
  const day = published && Number.isFinite(published) ? `${dayOf(published)} ` : ''
  return `${day}${safeName(title, 200) || 'Episode'}${extensionOf(url)}`
}

export class PodcastOffline {
  private files: Record<string, OfflineFile> = {}
  private loading: Promise<void> | null = null
  private queue: Job[] = []
  private current: (Job & { done: number; total: number }) | null = null
  private abort: AbortController | null = null
  private lastError: { url: string; title: string; error: string; at: number } | null = null
  private syncing = false
  // (asked again while a round ran - a new episode found by the regular fetch: one more round right after, not at the next hour)
  private syncAgain = false

  constructor(private readonly deps: OfflineDeps) {}

  private get indexFile() {
    return path.join(this.deps.dir, 'index.json')
  }

  /** Where a kept file lies on the card */
  private locate(f: { name: string; path?: string }): string {
    return f.path && this.deps.mediaDir ? path.join(this.deps.mediaDir, ...f.path.split('/')) : path.join(this.deps.dir, f.name)
  }

  // (read once; every caller waits for that same read - requests at the start, e.g. the display asking for all
  // podcasts at once, saw an empty list until it was done)
  private load(): Promise<void> {
    // (a failed save of the tidied list keeps what was read: the next save writes it)
    this.loading ??= this.readIndex().catch(() => undefined)
    return this.loading
  }

  // The list could not be read although it is there (cut off after a power cut): nothing in the folder is tidied away
  // then - with an empty list every kept episode counted as a stray and was deleted, the pinned ones too
  private indexBroken = false

  private async readIndex(): Promise<void> {
    let raw: string | undefined
    try {
      raw = await readFile(this.indexFile, 'utf8')
    } catch {
      raw = undefined // (none yet)
    }
    try {
      const data = raw === undefined ? {} : (JSON.parse(raw) as { files?: Record<string, OfflineFile> })
      this.files = data.files && typeof data.files === 'object' ? data.files : {}
    } catch (e) {
      this.files = {}
      this.indexBroken = true
      console.error(
        `${new Date().toLocaleString()}: [MuPiBox-Server] podcast offline list unreadable - the kept episodes stay in the folder, nothing is tidied: ${e}`,
      )
    }
    let changed = false
    for (const [k, f] of Object.entries(this.files)) {
      // (a file that is gone - deleted by hand, a card swapped - is not kept in the list)
      if (!(await stat(this.locate(f)).catch(() => null))) {
        delete this.files[k]
        changed = true
        continue
      }
      // (in the library already: it keeps its name there - the name of before is only for the files of the hash)
      if (f.path) continue
      // a list of before the keys: by the address, the file named after it - taken over under its key
      const url = f.url ?? k
      const key = episodeKey(url)
      const name = offlineName(url)
      if (key === k && f.url && f.name === name) continue
      if (f.name !== name) await rename(path.join(this.deps.dir, f.name), path.join(this.deps.dir, name)).catch(() => undefined)
      delete this.files[k]
      this.files[key] = { ...f, url, name }
      changed = true
    }
    if (changed) await this.save()
  }

  /** The kept file of this episode (by its key), or undefined */
  async fileOf(url: string): Promise<OfflineFile | undefined> {
    await this.load()
    return this.files[episodeKey(url)]
  }

  // (one write after the other, each to a file of its own: two at once - a download ending while an episode is deleted
  // in the app - shared index.json.tmp, and one of them failed at the rename although its file was done)
  private saveChain: Promise<void> = Promise.resolve()
  private saveSeq = 0
  private save(): Promise<void> {
    const run = this.saveChain.then(async () => {
      await mkdir(this.deps.dir, { recursive: true })
      const tmp = `${this.indexFile}.${process.pid}.${++this.saveSeq}.tmp`
      await writeFile(tmp, JSON.stringify({ files: this.files }))
      await rename(tmp, this.indexFile)
    })
    this.saveChain = run.catch(() => undefined)
    return run
  }

  /** A podcast's episodes, newest first, as the downloads see them */
  episodes(feed: string) {
    return this.deps.episodes(feed)
  }

  async list(feed?: string): Promise<Record<string, OfflineFile>> {
    await this.load()
    if (!feed) return { ...this.files }
    return Object.fromEntries(Object.entries(this.files).filter(([, f]) => f.feed === feed))
  }

  async status(feed?: string) {
    const files = await this.list(feed)
    const inFeed = (j: Job) => !feed || j.feed === feed
    return {
      files,
      bytes: Object.values(files).reduce((n, f) => n + f.bytes, 0),
      queued: this.queue.filter(inFeed).map((j) => j.url),
      current: this.current && inFeed(this.current) ? { url: this.current.url, title: this.current.title, done: this.current.done, total: this.current.total } : null,
      lastError: this.lastError && (!feed || this.queue.length === 0) ? this.lastError : null,
      free: await this.freeBytes(),
      reserve: RESERVE_BYTES,
    }
  }

  private async freeBytes(): Promise<number> {
    await mkdir(this.deps.dir, { recursive: true }).catch(() => undefined)
    const info = await statfs(this.deps.dir).catch(() => null)
    return info ? Number(info.bavail) * Number(info.bsize) : 0
  }

  /**
   * Keep this episode (pinned: until it is deleted or its time online ends; else as one of the newest N). Throws
   * not_downloadable when its source does not release it (see mayKeep).
   */
  async add(episode: OfflineEpisode, feed: string, pinned: boolean, podcast?: string): Promise<void> {
    await this.load()
    const { url, title } = episode
    if (!/^https?:\/\//.test(url)) throw new Error('not an http(s) address')
    if (!mayKeep(episode)) throw new Error('not_downloadable')
    const source = episode.download ?? url
    if (!/^https?:\/\//.test(source)) throw new Error('not an http(s) address')
    const until = episode.until ?? undefined
    const key = episodeKey(url)
    const have = this.files[key]
    if (have) {
      // (the address as the feed names it now: the app and the offline list compare with it)
      if ((pinned && !have.pinned) || have.url !== url || have.until !== until) {
        have.pinned ||= pinned
        have.url = url
        have.until = until
        await this.save()
      }
      return
    }
    const sameKey = (j: Job) => episodeKey(j.url) === key
    const queued = this.queue.find(sameKey) ?? (this.current && sameKey(this.current) ? this.current : undefined)
    if (queued) {
      queued.pinned ||= pinned
      return
    }
    this.queue.push({ url, source, feed, title, pinned, until, podcast, published: episode.published })
    void this.work()
  }

  /** Deletes the episode's file (or takes it out of the queue) */
  async remove(url: string): Promise<boolean> {
    await this.load()
    const key = episodeKey(url)
    this.queue = this.queue.filter((j) => episodeKey(j.url) !== key)
    if (this.current && episodeKey(this.current.url) === key) this.abort?.abort()
    const f = this.files[key]
    if (!f) return false
    delete this.files[key]
    const file = this.locate(f)
    await rm(file, { force: true })
    // (the podcast's folder goes with its last file - only when it is empty: there may be a picture or files of your own)
    if (f.path) await rmdir(path.dirname(file)).catch(() => undefined)
    await this.save()
    this.deps.changed()
    return true
  }

  private async work(): Promise<void> {
    if (this.current) return
    while (this.queue.length) {
      const job = this.queue.shift() as Job
      this.current = { ...job, done: 0, total: 0 }
      this.abort = new AbortController()
      try {
        await this.download(this.current, this.abort.signal)
        this.deps.changed()
      } catch (error) {
        if (!this.abort.signal.aborted) {
          this.lastError = { url: job.url, title: job.title, error: String((error as Error).message ?? error), at: Date.now() }
          console.error(`${new Date().toLocaleString()}: [MuPiBox-Server] podcast download failed (${job.title}): ${this.lastError.error}`)
        }
      } finally {
        this.current = null
        this.abort = null
      }
    }
  }

  /** Where an episode's file goes: <mediaDir>/<podcast>/<day> <title>.<ext>, or, without a library folder, <dir>/<hash>.<ext> */
  private target(job: Job): { dir: string; name: string; rel?: string } {
    if (!this.deps.mediaDir) return { dir: this.deps.dir, name: offlineName(job.url) }
    const folder = this.folderOf(job.feed, job.podcast)
    const dir = path.join(this.deps.mediaDir, folder)
    const taken = new Set(Object.values(this.files).filter((f) => f.path).map((f) => (f.path as string).toLowerCase()))
    const wanted = episodeFileName(job.title, job.published, job.url)
    const ext = path.extname(wanted)
    const stem = wanted.slice(0, wanted.length - ext.length)
    // (a name that is there already - two episodes of one title and day, a file of your own - gets a number)
    for (let n = 1; ; n++) {
      const name = n === 1 ? wanted : `${stem} (${n})${ext}`
      if (!taken.has(`${folder}/${name}`.toLowerCase()) && !existsSync(path.join(dir, name))) return { dir, name, rel: `${folder}/${name}` }
    }
  }

  /** The folder of a podcast: the one its files lie in already, else its name (a number behind it when another podcast has that name) */
  private folderOf(feed: string, podcast?: string): string {
    for (const f of Object.values(this.files)) if (f.feed === feed && f.path) return f.path.split('/')[0]
    const base = safeName(podcast, 100) || 'Podcast'
    const others = new Set(Object.values(this.files).filter((f) => f.path && f.feed !== feed).map((f) => (f.path as string).split('/')[0].toLowerCase()))
    for (const j of [...this.queue, ...(this.current ? [this.current] : [])]) if (j.feed !== feed && j.podcast) others.add(safeName(j.podcast, 100).toLowerCase())
    let name = base
    for (let n = 2; others.has(name.toLowerCase()); n++) name = `${base} (${n})`
    return name
  }

  private async download(job: Job & { done: number; total: number }, outer: AbortSignal): Promise<void> {
    const { dir, name, rel } = this.target(job)
    await mkdir(dir, { recursive: true })
    const target = path.join(dir, name)
    // (hidden in the library: a half file is no episode)
    const part = rel ? path.join(dir, `.${name}.part`) : `${target}.part`
    // (cancelled from the app, or taking longer than an hour)
    const both = new AbortController()
    const timer = setTimeout(() => both.abort(new Error('download took too long')), DOWNLOAD_TIMEOUT_MS)
    outer.addEventListener('abort', () => both.abort(outer.reason), { once: true })
    const signal = both.signal
    try {
      await this.fetchTo(job, signal, name, target, part, rel)
    } finally {
      clearTimeout(timer)
    }
  }

  private async fetchTo(job: Job & { done: number; total: number }, signal: AbortSignal, name: string, target: string, part: string, rel?: string): Promise<void> {
    const response = await this.deps.openRemote(job.source, signal)
    const type = response.headers.get('content-type') ?? ''
    if (type && /^(text|application\/(json|xml|xhtml))/i.test(type)) {
      await response.body?.cancel()
      throw new Error(`no audio file (${type})`)
    }
    const room = (await this.freeBytes()) - RESERVE_BYTES
    const advertised = Number.parseInt(response.headers.get('content-length') ?? '0', 10) || 0
    job.total = advertised
    if (advertised > MAX_FILE_BYTES || advertised > room || room <= 0) {
      await response.body?.cancel()
      throw new Error(advertised > MAX_FILE_BYTES ? 'file too large' : 'not_enough_space')
    }
    const limit = Math.min(room, MAX_FILE_BYTES)
    const count = new Transform({
      transform(chunk: Buffer, _enc, done) {
        job.done += chunk.length
        done(job.done > limit ? new Error(job.done > MAX_FILE_BYTES ? 'file too large' : 'not_enough_space') : null, chunk)
      },
    })
    if (!response.body) throw new Error('empty answer')
    try {
      await pipeline(Readable.fromWeb(response.body as import('node:stream/web').ReadableStream), count, createWriteStream(part), { signal })
      if (job.done === 0) throw new Error('empty file')
      await rename(part, target)
    } catch (error) {
      await rm(part, { force: true })
      throw error
    }
    this.files[episodeKey(job.url)] = {
      name,
      ...(rel ? { path: rel } : {}),
      url: job.url,
      feed: job.feed,
      title: job.title,
      bytes: job.done,
      at: Date.now(),
      pinned: job.pinned,
      ...(job.until ? { until: job.until } : {}),
    }
    await this.save()
  }

  /**
   * The files that still lie in deps.dir (named by hash) of this podcast go into its folder in the library, named after
   * their day and title. A move on the same card is a rename; over two cards it is a copy.
   */
  private async moveIntoLibrary(feed: string, podcast: string | undefined, episodes: OfflineEpisode[]): Promise<void> {
    if (!this.deps.mediaDir) return
    const byKey = new Map(episodes.map((e) => [episodeKey(e.url), e] as const))
    let changed = false
    for (const [key, f] of Object.entries(this.files)) {
      if (f.feed !== feed || f.path) continue
      const from = path.join(this.deps.dir, f.name)
      if (!(await stat(from).catch(() => null))) continue
      const now = byKey.get(key)
      const { dir, name, rel } = this.target({ url: f.url, feed, title: f.title, podcast, published: now?.published } as Job)
      if (!rel) continue
      await mkdir(dir, { recursive: true })
      const to = path.join(dir, name)
      try {
        await rename(from, to)
      } catch {
        try {
          await copyFile(from, to)
          await rm(from, { force: true })
        } catch {
          await rm(to, { force: true }).catch(() => undefined)
          continue
        }
      }
      this.files[key] = { ...f, name, path: rel }
      changed = true
    }
    if (changed) {
      await this.save()
      this.deps.changed()
    }
  }

  /**
   * One podcast as its setting says: its newest `keep` episodes (of the chosen ones, `pick`) that may be kept there
   * (the missing ones queued), the others that came that way deleted. Pinned ones stay - unless their source no
   * longer releases them.
   */
  async syncFeed(feed: string, keep: number, pick?: string, all?: FeedSetting[] | null, podcast?: string): Promise<void> {
    await this.load()
    const episodes = await this.deps.episodes(feed)
    if (!episodes) return // (feed not readable now: nothing is deleted on that basis)
    await this.moveIntoLibrary(feed, podcast, episodes)
    // (the same podcast on another tile, in the library of another user: what each one keeps is kept - the files are the
    // box's. The settings of all not readable now: the files of this one added, none deleted)
    const others = all !== undefined ? all : await this.deps.feeds().catch(() => null)
    const settings = [{ keep, pick }, ...(others ?? []).filter((f) => f.feed === feed)]
    const chosen = settings.flatMap((s) => pickEpisodes(episodes, s.pick).filter((e) => mayKeep(e)).slice(0, Math.max(0, Math.min(s.keep, MAX_KEEP))))
    const wanted = [...new Map(chosen.map((e) => [episodeKey(e.url), e] as const)).values()]
    const wantedKeys = new Set(wanted.map((e) => episodeKey(e.url)))
    for (const e of wanted) await this.add(e, feed, false, podcast)
    this.queue = this.queue.filter((j) => j.feed !== feed || j.pinned || wantedKeys.has(episodeKey(j.url)))
    const byKey = new Map(episodes.map((e) => [episodeKey(e.url), e]))
    for (const [key, f] of Object.entries(this.files)) {
      if (f.feed !== feed) continue
      const now = byKey.get(key)
      // (released no longer, or its end date moved: taken from the feed as it is now)
      if (now && !mayKeep(now)) await this.remove(f.url)
      else if (!f.pinned && !wantedKeys.has(key) && others) await this.remove(f.url)
      else if (now && (now.until ?? undefined) !== f.until) await this.add(now, feed, f.pinned, podcast)
    }
  }

  /** Files whose time online is over: deleted (pinned ones too) - also when no feed can be read now */
  async removeExpired(now = Date.now()): Promise<void> {
    await this.load()
    for (const f of Object.values(this.files)) if (f.until && f.until <= now) await this.remove(f.url)
    this.queue = this.queue.filter((j) => !(j.until && j.until <= now))
  }

  /** Every podcast of the library; the files of podcasts no longer in it go */
  async syncAll(): Promise<void> {
    if (this.syncing) {
      this.syncAgain = true
      return
    }
    this.syncing = true
    this.syncAgain = false
    try {
      await this.removeExpired()
      const feeds = await this.deps.feeds()
      if (!feeds) return
      const inLibrary = new Set(feeds.map((f) => f.feed))
      for (const f of Object.values(this.files)) if (!inLibrary.has(f.feed)) await this.remove(f.url)
      const done = new Set<string>()
      for (const { feed, keep, pick, name } of feeds) {
        if (done.has(feed)) continue
        done.add(feed)
        const has = Object.values(this.files).some((f) => f.feed === feed)
        if (feeds.some((f) => f.feed === feed && f.keep > 0) || has) await this.syncFeed(feed, keep, pick, feeds, name).catch(() => undefined)
      }
      await this.cleanStrays()
    } finally {
      this.syncing = false
    }
    if (this.syncAgain) await this.syncAll()
  }

  // Files in the folder that the list does not know (a crash between writing and noting it): gone
  private async cleanStrays(): Promise<void> {
    if (this.indexBroken) return
    const names = await readdir(this.deps.dir).catch(() => [] as string[])
    for (const name of names) {
      // (the list as it is now, not as it was before readdir: a download finished meanwhile is in it already; the
      // current download is kept under both its names - between its rename and its note in the list it has the final one)
      const known = new Set(Object.values(this.files).map((f) => f.name))
      const current = this.current ? offlineName(this.current.url) : ''
      if (name === 'index.json' || name.endsWith('.tmp') || known.has(name) || (current && (name === current || name === `${current}.part`))) continue
      if (OFFLINE_EXTENSIONS.some((e) => name.endsWith(e) || name.endsWith(`${e}.part`))) await rm(path.join(this.deps.dir, name), { force: true })
    }
    // (in the library folders only the half files of ours - hidden, ".<name>.part" - are tidied: the rest may be yours)
    if (!this.deps.mediaDir) return
    const folders = new Set(Object.values(this.files).flatMap((f) => (f.path ? [f.path.split('/')[0]] : [])))
    const working = this.current ? this.target(this.current) : null
    for (const folder of folders) {
      const dir = path.join(this.deps.mediaDir, folder)
      for (const name of await readdir(dir).catch(() => [] as string[])) {
        if (name.startsWith('.') && name.endsWith('.part') && !(working && working.dir === dir && name === `.${working.name}.part`)) await rm(path.join(dir, name), { force: true })
      }
    }
  }

  /** Runs syncAll a few minutes after the start and then every hour */
  start(): void {
    const run = () => void this.syncAll().catch((e) => console.error(`${new Date().toLocaleString()}: [MuPiBox-Server] podcast offline sync: ${e}`))
    setTimeout(run, 3 * 60 * 1000).unref()
    setInterval(run, 60 * 60 * 1000).unref()
  }
}
