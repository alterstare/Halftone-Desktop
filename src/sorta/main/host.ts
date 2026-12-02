// Sorta's main-process side, embeddable: the standalone app (./index.ts) and
// Halftone both call initSorta() with a small host (how to reach the window).
// Owns the core, the sorta-img:// protocol, the IPC handlers, the watch-folder
// watchers and the background jobs. The data folder is shared between the two
// apps, so it is locked while one of them uses it.
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, net, protocol, session, shell } from 'electron'
import type { CustomScheme, OpenDialogOptions, SaveDialogOptions } from 'electron'
import { existsSync, mkdirSync, promises as fsp, readFileSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'fs'
import { join } from 'path'
import { pathToFileURL } from 'url'
import { SortaCore, CancelledError } from '../core'
import { NewerDataError } from '../core/db'
import { isInside } from '../core/pipeline/scan'
import { ChallengeError, setBrowserGet, type NetResponse } from '../core/pipeline/booruNet'
import { IPC } from '../shared/ipc'
import { connectSmb } from '../core/smb'
import type { JobSummary, SortaStatus } from '../shared/ipc'
import type { LibraryFilter, ModelId, NameChange, OrgImportNode, PackExportOptions, Rating, RatingPick, ReviewKind, Settings } from '../shared/types'

export interface SortaHostOptions {
  dataDir: string
  appName: string // shown to the other app while this one holds the data folder
  appVersion: string
  embedded?: boolean
  // Open the data folder only when the Sorta screen first asks (Halftone: the
  // standalone app stays usable until Sorta is opened inside Halftone).
  lazy?: boolean
  window: () => BrowserWindow | null // parent for dialogs
  icon?: string // for Sorta's own windows (구글 렌즈); packaged builds fall back to the exe icon
  send: (channel: string, payload: unknown) => void // to the Sorta renderer
  onTheme?: (theme: Settings['theme']) => void
  onSettingsSaved?: (patch: Partial<Settings>, s: Settings) => void
}

let opts: SortaHostOptions
let core: SortaCore
let status: SortaStatus = { ready: false }

// sorta-img://f/<base64url path> — serves originals and thumbnails, but only
// files Sorta knows: inside a registered folder (sources / organize / thumb
// cache) or an image already in the DB (its source folder may since have been
// removed from the list). Register before app ready.
export const SORTA_SCHEME: CustomScheme = {
  scheme: 'sorta-img',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true }
}

const send = (channel: string, payload?: unknown): void => opts.send(channel, payload)
const dlgOpen = (o: OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> => {
  const w = opts.window()
  return w ? dialog.showOpenDialog(w, o) : dialog.showOpenDialog(o)
}
const dlgSave = (o: SaveDialogOptions): Promise<Electron.SaveDialogReturnValue> => {
  const w = opts.window()
  return w ? dialog.showSaveDialog(w, o) : dialog.showSaveDialog(o)
}

function allowedRoots(): string[] {
  const s = core.settings()
  return [...s.sourceDirs, s.organizeDir, core.paths.thumbsDir].filter(Boolean)
}

const UNC_TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  jxl: 'image/jxl',
  heic: 'image/heic',
  heif: 'image/heif'
}

function handleImages(): void {
  protocol.handle('sorta-img', async (req) => {
    if (!status.ready) return new Response('not ready', { status: 503 })
    try {
      const seg = new URL(req.url).pathname.replace(/^\//, '')
      const path = Buffer.from(seg, 'base64url').toString('utf-8')
      const known = allowedRoots().some((r) => isInside(path, r)) || !!core.db.prepare('SELECT 1 FROM images WHERE path = ? OR thumbnail_path = ?').get(path, path)
      if (!known) return new Response('forbidden', { status: 403 })
      // NAS (SMB) UNC paths become file://host/... URLs that net.fetch refuses —
      // read those directly.
      if (/^[\\/]{2}[^\\/]/.test(path)) {
        const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase()
        return new Response(new Uint8Array(await fsp.readFile(path)), {
          status: 200,
          headers: { 'Content-Type': UNC_TYPES[ext] ?? 'application/octet-stream', 'Cache-Control': 'public, max-age=604800' }
        })
      }
      const res = await net.fetch(pathToFileURL(path).toString())
      const headers = new Headers(res.headers)
      headers.set('Cache-Control', 'public, max-age=604800')
      return new Response(res.body, { status: res.status, headers })
    } catch {
      return new Response('bad request', { status: 400 })
    }
  })
}

const changed = (): void => send(IPC.libraryChanged)

// Run a queued job and turn its outcome into a one-line summary.
async function summarize<T>(p: Promise<T>, ok: (v: T) => string): Promise<JobSummary> {
  try {
    const v = await p
    changed()
    return { ok: true, message: ok(v) }
  } catch (e) {
    changed()
    if (e instanceof CancelledError) return { ok: false, message: '취소했습니다.' }
    return { ok: false, message: String((e as Error)?.message ?? e) }
  }
}

async function classifyJob(): Promise<JobSummary> {
  const r = await summarize(core.runClassify().done, (r) =>
    r === null ? '모델이 없어 분류를 건너뛰었습니다. 설정에서 모델을 받으세요.' : `${r.classified}장 분류${r.failed ? `, ${r.failed}장 실패` : ''}`
  )
  learnRefreshSoon(0) // newly classified open pictures → compare with learned characters
  return r
}

// Re-decide from stored scores; a failure shows as a toast instead of vanishing.
async function redecideJob(): Promise<void> {
  const r = await summarize(core.runRedecide().done, () => '')
  if (!r.ok) send(IPC.toast, { ok: false, message: `기준 다시 적용 실패: ${r.message}` })
  void reorganizeJob()
}

// 분류 정보 파일: the organize folder's file written somewhere else (another
// PC, a reinstall) → its pictures come in already classified.
async function libFileCheck(): Promise<void> {
  const file = await core.pendingLibFile()
  if (!file) return
  const r = await summarize(core.runRestore(file, { learned: core.settings().libraryFileLearned }, '분류 정보 파일 불러오기').done, (x) =>
    restoredMessage(x)
  )
  if (r.message) send(IPC.toast, r)
  learnRefreshSoon(500)
}

function restoredMessage(x: { added: number; relinked: number; missing: number; changed: number }): string {
  const parts = [`${x.added}장 불러옴`]
  if (x.relinked) parts.push(`위치 갱신 ${x.relinked}장`)
  if (x.missing) parts.push(`폴더에 없음 ${x.missing}장`)
  if (x.changed) parts.push(`파일이 바뀌어 건너뜀 ${x.changed}장`)
  return `분류 정보 파일 · ${parts.join(' · ')} · Ctrl+Z로 되돌리기`
}

// Rewrite the file once changes have settled (no change between two ticks).
let libTimer: NodeJS.Timeout | null = null
let libSeen = -1
let libWriting = false
function libTick(): void {
  void mobileCheck()
  if (!status.ready || libWriting || !core.libFileDirty()) return
  const mark = core.changeMark()
  if (mark !== libSeen) {
    libSeen = mark
    return
  }
  libWriting = true
  core
    .writeLibFile(opts.appVersion)
    .catch(() => {
      /* folder gone / busy — tried again on the next change */
    })
    .finally(() => (libWriting = false))
}

// Sorta 모바일's changes (files in <정리 폴더>/.sorta/mobile) → applied here.
let mobileBusy = false
async function mobileCheck(): Promise<void> {
  if (!status.ready || mobileBusy) return
  mobileBusy = true
  try {
    const files = await core.pendingMobileEdits()
    if (!files.length) return
    let learn: string[] = []
    const r = await summarize(
      core.runMobileEdits(files, (p) => shell.trashItem(p)).done.then((x) => ((learn = x.learn), x)),
      (x) => (x.applied || x.skipped ? `모바일 변경 ${x.applied}건 반영${x.skipped ? ` · 찾지 못해 건너뜀 ${x.skipped}건` : ''} · Ctrl+Z로 되돌리기` : '')
    )
    if (r.message) send(IPC.toast, r)
    learnRefreshSoon(500) // confirmations → references; organized pictures follow
    // 학습 예약 from the phone: learned right away (a queued job like 학습 on the PC)
    if (learn.length) void resolveTags(learn).then(learnJob).then((x) => send(IPC.toast, { ...x, message: `모바일 학습 예약 · ${x.message}` }))
  } finally {
    mobileBusy = false
  }
}

// 학습 예약 from the phone may be a name typed there (its Danbooru search can
// be blocked): the exact tag when the site has it, else its best match.
async function resolveTags(tags: string[]): Promise<string[]> {
  const out: string[] = []
  for (const t of tags) {
    const hits = await core.searchBooruTags(t).catch(() => [])
    const tag = hits.find((h) => h.name === t)?.name ?? hits[0]?.name ?? t
    if (!out.includes(tag)) out.push(tag)
  }
  return out
}

// 캐릭터 학습 (the 학습 screen, or 학습 예약 from Sorta 모바일).
async function learnJob(tags: string[]): Promise<JobSummary> {
  cfDismissed = false
  const r = await summarize(core.runLearn(tags).done, (x) =>
    x === null
      ? '캐릭터 학습 모델이 없습니다. 설정 → 모델에서 받으세요.'
      : `${x.characters}명 학습 (참고 그림 ${x.refs}장)${x.skipped.length ? ` · 그림 부족으로 ${x.skipped.length}명 제외` : ''}${x.failed.length ? ` · 접속 문제로 ${x.failed.length}명 실패 (다시 학습하면 이어서 받습니다)` : ''}`
  )
  if (r.ok) void learnRefreshJob()
  return r
}

// Organized images follow classification changes (moved to their new folder).
async function reorganizeJob(): Promise<void> {
  if (!core.settings().organizeDir) return
  const r = await summarize(core.runReorganize().done, (x) => (x.moved ? `정리 폴더 갱신: ${x.moved}장 이동` : ''))
  if (r.message) send(IPC.toast, r)
}

// 구글 렌즈로 찾기: the only feature that sends a picture out, so it needs
// the opt-in setting and a click. Only pictures in the library; a downscaled
// JPEG (no metadata) is posted to Lens in a separate window. Links opening a
// new window go to the user's browser.
let lensWin: BrowserWindow | null = null
async function imageSearch(path: string): Promise<void> {
  if (!core.settings().allowImageSearch) throw new Error('설정에서 "이미지 검색 허용"을 켜야 합니다')
  if (!core.db.prepare('SELECT 1 FROM images WHERE path = ?').get(path)) throw new Error('라이브러리에 없는 그림입니다')
  const sharp = (await import('sharp')).default
  const jpeg = await sharp(path, { animated: false }).rotate().resize(1000, 1000, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer()
  const boundary = `----sorta${Date.now().toString(16)}`
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="encoded_image"; filename="image.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    jpeg,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ])
  if (!lensWin || lensWin.isDestroyed()) {
    lensWin = new BrowserWindow({
      width: 1180,
      height: 860,
      title: '구글 렌즈',
      autoHideMenuBar: true,
      ...(opts.icon && existsSync(opts.icon) ? { icon: opts.icon } : {}),
      webPreferences: { partition: 'persist:sorta-lens', contextIsolation: true, nodeIntegration: false, sandbox: true }
    })
    lensWin.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:\/\//.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
  }
  lensWin.show()
  lensWin.focus()
  await lensWin.loadURL('https://lens.google.com/v3/upload?hl=ko', {
    postData: [{ type: 'rawData', bytes: body }],
    extraHeaders: `Content-Type: multipart/form-data; boundary=${boundary}`
  })
}

// Cloudflare check for character learning: donmai (Danbooru / Safebooru) can
// answer API requests with its "Just a moment…" page, which Node can't get
// past. The check is then shown in a window for the user to clear by hand —
// never solved behind their back (same as Halftone's 일반 만화). The
// clearance cookie stays in that window's session, and the requests run as
// fetch() inside the window's page (same origin, so the cookie — Partitioned
// by Cloudflare — goes along), until Cloudflare asks again.
const CF_PARTITION = 'persist:sorta-booru'
// Turnstile cross-checks the UA against the client hints, in its own
// cross-origin frame too, which only the app-wide fallback reaches (Halftone
// sets the same). Plain Chrome of the version this Electron ships.
const CHROME_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`
const CF_WAIT_MS = 3 * 60_000
let cfWin: BrowserWindow | null = null
let cfShown = false // shown by us for a check (hidden again once it's cleared)
let cfDismissed = false // closed during a check: don't pop up again until the next 학습
// Set from the main document's `cf-mitigated` header, never by running script
// in the page: Halftone found that polling a challenge page made Cloudflare
// reject the clearance it had just issued.
let cfOnChallenge = false
let cfChain: Promise<unknown> = Promise.resolve()

function cfWindow(): BrowserWindow {
  if (cfWin && !cfWin.isDestroyed()) return cfWin
  app.userAgentFallback = CHROME_UA
  const ses = session.fromPartition(CF_PARTITION)
  ses.setUserAgent(CHROME_UA)
  const w = new BrowserWindow({
    show: false,
    width: 900,
    height: 720,
    title: 'Sorta — 사이트 확인',
    autoHideMenuBar: true,
    ...(opts.icon && existsSync(opts.icon) ? { icon: opts.icon } : {}),
    webPreferences: { partition: CF_PARTITION, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false }
  })
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  ses.webRequest.onHeadersReceived((d, cb) => {
    if (d.resourceType === 'mainFrame' && d.webContentsId === w.webContents.id)
      cfOnChallenge = Object.keys(d.responseHeaders ?? {}).some((k) => k.toLowerCase() === 'cf-mitigated')
    cb({ responseHeaders: d.responseHeaders })
  })
  // Closing only hides it (the session's page is where requests run); it goes
  // with the app window (a hidden window left over would keep the app open).
  w.on('close', (e) => {
    e.preventDefault()
    w.hide()
    if (cfShown) cfDismissed = true
  })
  w.on('closed', () => (cfWin = null))
  const drop = (): void => {
    if (!w.isDestroyed()) w.destroy()
  }
  opts.window()?.once('closed', drop)
  app.once('before-quit', drop)
  return (cfWin = w)
}

// Cloudflare cookie for the host already (it may pass the check by itself).
async function cfHasClearance(host: string): Promise<boolean> {
  // Partitioned cookies don't come back from get({ url }) — match by hand.
  const cookies = await session.fromPartition(CF_PARTITION).cookies.get({}).catch(() => [])
  return cookies.some((c) => {
    const d = (c.domain ?? '').replace(/^\./, '')
    return c.name === 'cf_clearance' && !!d && (host === d || host.endsWith('.' + d))
  })
}

const cfFail = (): ChallengeError => new ChallengeError('사이트 확인(Cloudflare)을 마치지 않아 학습을 멈췄습니다. 다시 학습하면 확인 창이 열립니다.')

// The window shows a page of `url`'s site past the check: load it, and on a
// check wait — hidden for a few seconds if a cookie may let it through, else
// shown for the user to clear.
async function cfReady(url: string, signal?: AbortSignal): Promise<BrowserWindow> {
  const w = cfWindow()
  const cur = w.webContents.getURL()
  if (cur && new URL(cur).origin === new URL(url).origin && !cfOnChallenge) return w
  await w.loadURL(url).catch(() => {}) // a challenge page or a JSON body both finish loading
  if (!cfOnChallenge) return w
  if (cfDismissed) throw cfFail()
  const since = Date.now()
  const quiet = (await cfHasClearance(new URL(url).hostname)) ? 5000 : 0
  try {
    while (cfOnChallenge) {
      if (signal?.aborted) throw new CancelledError()
      if (w.isDestroyed() || cfDismissed || Date.now() - since > CF_WAIT_MS) throw cfFail()
      if (!cfShown && Date.now() - since >= quiet) {
        cfShown = true
        w.show()
        w.focus()
        send(IPC.toast, { ok: false, message: '사이트 확인이 필요합니다. 열린 창에서 확인을 마치면 학습을 이어 갑니다.' })
      }
      await new Promise((r) => setTimeout(r, 500))
    }
  } finally {
    if (cfShown && !w.isDestroyed()) w.hide()
    cfShown = false
  }
  return w
}

// GET `url` as fetch() in the window's page. One at a time (one window).
function booruBrowserGet(url: string, signal?: AbortSignal): Promise<NetResponse> {
  const run = async (): Promise<NetResponse> => {
    for (let attempt = 0; ; attempt++) {
      const w = await cfReady(url, signal)
      const r = (await w.webContents.executeJavaScript(
        `fetch(${JSON.stringify(url)}, { credentials: 'include' }).then(async (r) => {
          const b = new Uint8Array(await r.arrayBuffer())
          let s = ''
          for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000))
          return { status: r.status, cf: r.headers.has('cf-mitigated'), body: btoa(s) }
        })`
      )) as { status: number; cf: boolean; body: string }
      // The clearance ran out between requests: the page asks again.
      if (r.cf && attempt === 0) {
        cfOnChallenge = true
        continue
      }
      const buf = Buffer.from(r.body, 'base64')
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        json: async () => JSON.parse(buf.toString('utf8')),
        bytes: async () => buf
      }
    }
  }
  const p = cfChain.then(run, run)
  cfChain = p.catch(() => {})
  return p
}

// Embed / rebuild references / compare with learned characters. Coalesced:
// review clicks in a row trigger one refresh a moment later.
let refreshTimer: NodeJS.Timeout | null = null
// Only when something it depends on changed (new pictures, confirmations,
// learned references, thresholds) — otherwise it would redo the same work.
function learnRefreshSoon(ms = 2500): void {
  if (refreshTimer) clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => void core.learnRefreshNeeded().then((need) => {
    if (need) void learnRefreshJob()
  }), ms)
}
async function learnRefreshJob(): Promise<JobSummary> {
  const r = await summarize(core.runLearnRefresh().done, (x) =>
    x === null ? '캐릭터 학습 모델이 없습니다. 설정 → 모델에서 받으세요.' : `학습한 캐릭터와 비교 완료 (참고 그림 ${x.refs}장)`
  )
  void reorganizeJob() // decisions may have changed
  return r
}

function assistJob(): Promise<JobSummary> {
  return summarize(core.runAssist().done, (n) => `보조 모델로 ${n}장 다시 확인`)
}

// A model was installed / removed: the game table re-places characters, an
// assist model can settle open images.
function afterModelChange(id: ModelId): void {
  if (id === 'wd') void core.downloadModel('series').done.then(() => redecideJob()).catch(() => {})
  if (id === 'series' || id === 'pixai') void redecideJob()
  if ((id === 'pixai' || id === 'camie') && core.settings().assistMode !== 'none') void assistJob()
}

// Import new files, then classify when a model is installed.
async function importJob(): Promise<JobSummary> {
  const imp = await summarize(core.runImport().done, (r) => {
    const parts = [`${r.added}장 추가`]
    if (r.moved) parts.push(`${r.moved}장 위치 갱신`)
    if (r.skipped) parts.push(`중복 ${r.skipped}장 제외`)
    if (r.removed) parts.push(`완전히 같은 파일 ${r.removed}장 삭제됨 폴더로`)
    if (r.failed.length) parts.push(`${r.failed.length}장 실패`)
    return parts.join(', ')
  })
  if (!imp.ok) return imp
  void summarize(core.runFileStats().done, () => '') // size / date for sorting
  const models = await core.models()
  if (!models.find((x) => x.id === 'wd')?.installed) return { ok: true, message: `${imp.message} · 모델이 없어 분류는 건너뛰었습니다` }
  const cls = await classifyJob()
  return { ok: cls.ok, message: `${imp.message} · ${cls.message}` }
}

// 라이브러리 갱신: import (new files, moves inside the source folders →
// classify), then drop pictures whose file is gone.
async function refreshJob(): Promise<JobSummary> {
  const imp = await importJob()
  if (!imp.ok) return imp
  const pr = await summarize(core.runPruneMissing().done, (r) => {
    const parts: string[] = []
    if (r.relinked) parts.push(`옮긴 그림 ${r.relinked}장 다시 연결`)
    if (r.removed) parts.push(`없어진 그림 ${r.removed}장 정리`)
    if (r.kept) parts.push(`연결되지 않은 폴더의 그림 ${r.kept}장 유지`)
    return parts.join(', ')
  })
  if (!pr.ok) return pr
  learnRefreshSoon() // confirmed pictures may be gone → references change
  return { ok: true, message: [imp.message, pr.message].filter(Boolean).join(' · ') }
}

// 감시 폴더: new files in the source folders are imported (→ classify →
// learned-character check → organized images follow). Bursts are coalesced.
// Only files that appeared: a delete / move away (the file is gone) doesn't
// import — deleted pictures leave the library at start-up or on 갱신.
let watchers: FSWatcher[] = []
let watchTimer: NodeJS.Timeout | null = null
function restartWatch(): void {
  for (const w of watchers) w.close()
  watchers = []
  const s = core.settings()
  if (!s.watch) return
  const skip = [s.organizeDir, core.paths.thumbsDir].filter(Boolean)
  for (const dir of s.sourceDirs) {
    try {
      const w = watch(dir, { recursive: true }, (_ev, name) => {
        if (!name) return
        const file = join(dir, name.toString())
        if (skip.some((r) => isInside(file, r)) || !existsSync(file)) return
        if (watchTimer) clearTimeout(watchTimer)
        watchTimer = setTimeout(() => {
          watchTimer = null
          void importJob().then((r) => send(IPC.toast, { ...r, message: `감시 폴더: ${r.message}` }))
        }, 3000)
      })
      w.on('error', () => w.close())
      watchers.push(w)
    } catch {
      // folder missing — skipped until the settings change
    }
  }
}

function registerIpc(): void {
  ipcMain.handle(IPC.appInfo, () => ({
    version: opts.appVersion,
    embedded: !!opts.embedded,
    dataDir: core.paths.dataDir,
    dbPath: core.paths.dbPath,
    schemaVersion: core.schemaVersion
  }))
  ipcMain.handle(IPC.getSettings, () => core.settings())
  // Keep the window wide enough for the library toolbar (마스킹 · n장 never cut
  // off): never below the window's own minimum, set at creation. 0 = the
  // library isn't showing (other view / Halftone left 캐릭터 분류) → that minimum.
  let baseMin: number[] | null = null
  ipcMain.on(IPC.setMinWidth, (_e, need: number) => {
    const w = opts.window()
    if (!w || w.isDestroyed()) return
    if (!baseMin) baseMin = w.getMinimumSize()
    const frame = w.getSize()[0] - w.getContentSize()[0]
    const width = need > 0 ? Math.max(baseMin[0], Math.ceil(need) + frame) : baseMin[0]
    w.setMinimumSize(width, baseMin[1])
    // A raised minimum doesn't resize the window by itself (Windows applies it
    // on the next drag) → widen a narrower window now.
    const [cw, ch] = w.getSize()
    if (cw < width && !w.isMaximized() && !w.isFullScreen()) w.setSize(width, ch)
  })
  ipcMain.handle(IPC.saveSettings, (_e, patch: Partial<Settings>) => {
    const s = core.saveSettings(patch)
    opts.onTheme?.(s.theme)
    // New thresholds / ignored tags apply to everything already classified
    // (from the stored scores — no model run).
    if (patch.thresholds || patch.ignoredCharacterTags || patch.assistMode) void redecideJob()
    // Assist turned on → ask it about the images the main tagger left open.
    if (patch.assistMode && patch.assistMode !== 'none') void assistJob()
    if ('watch' in patch || patch.sourceDirs || 'organizeDir' in patch) restartWatch()
    if (patch.organizeDir) void libFileCheck() // a folder another Sorta organized
    opts.onSettingsSaved?.(patch, s)
    if (('splitByRating' in patch || 'moveAuto' in patch) && !patch.thresholds) void reorganizeJob()
    return s
  })
  ipcMain.handle(IPC.cancelJob, (_e, id: number) => core.queue.cancel(id))
  ipcMain.handle(IPC.smbConnect, (_e, o: { address: string; user?: string; password?: string }) => connectSmb(o))
  ipcMain.handle(IPC.pickFolder, async () => {
    const r = await dlgOpen({ properties: ['openDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle(IPC.runImport, () => importJob())
  ipcMain.handle(IPC.refreshLibrary, () => refreshJob())
  ipcMain.handle(IPC.organizePlan, () => core.organizePlan())
  ipcMain.handle(IPC.organize, () =>
    summarize(core.runOrganize().done, (r) => `${r.moved}장 정리${r.failed.length ? `, ${r.failed.length}장 실패` : ''} · Ctrl+Z로 되돌리기`)
  )
  ipcMain.handle(IPC.characters, () => core.characters())
  ipcMain.handle(IPC.affiliations, (_e, s: string) => core.affiliations(s))
  ipcMain.handle(IPC.unknownClusters, () => core.unknownClusters())
  ipcMain.handle(IPC.runClassify, () => classifyJob())
  ipcMain.handle(IPC.reclassifyAll, () => {
    core.markAllForReclassify()
    return classifyJob()
  })
  ipcMain.handle(IPC.models, () => core.models())
  ipcMain.handle(IPC.downloadModel, async (_e, id: ModelId) => {
    const r = await summarize(core.downloadModel(id).done, () => '모델을 받았습니다.')
    if (r.ok) afterModelChange(id)
    return r
  })
  ipcMain.handle(IPC.deleteModel, async (_e, id: ModelId) => {
    await core.deleteModel(id)
    afterModelChange(id)
  })
  ipcMain.handle(IPC.runAssist, () => assistJob())
  ipcMain.handle(IPC.tree, (_e, r?: RatingPick[], g?: number[], f?: string[]) => core.tree(r, g, f))
  // Collections change no classification: refresh the views only.
  const collect =
    <A extends unknown[], R>(fn: (...a: A) => R) =>
    (_e: unknown, ...a: A): R => {
      const r = fn(...a)
      changed()
      return r
    }
  ipcMain.handle(IPC.setFavorite, collect((ids: number[], on: boolean) => core.setFavorite(ids, on)))
  ipcMain.handle(IPC.setStars, collect((ids: number[], n: number) => core.setStars(ids, n)))
  ipcMain.handle(IPC.groups, () => core.groups())
  ipcMain.handle(IPC.createGroup, collect((n: string, ids?: number[]) => core.createGroup(n, ids)))
  ipcMain.handle(IPC.renameGroup, collect((id: number, n: string) => core.renameGroup(id, n)))
  ipcMain.handle(IPC.deleteGroup, collect((id: number) => core.deleteGroup(id)))
  ipcMain.handle(IPC.setGroupMembership, collect((ids: number[], g: number, on: boolean) => core.setGroupMembership(ids, g, on)))
  ipcMain.handle(IPC.exportPack, async (_e, o: PackExportOptions) => {
    const d = new Date()
    const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`
    const r = await dlgSave({
      title: 'Sorta 공유 파일로 내보내기',
      defaultPath: `sorta-${stamp}.sortapack`,
      filters: [{ name: 'Sorta 공유 파일', extensions: ['sortapack'] }]
    })
    if (r.canceled || !r.filePath) return null
    try {
      const n = await core.exportPack(r.filePath, opts.appVersion, o)
      return { ok: true, message: `내보내기 완료 · ${(n / 1048576).toFixed(1)}MB · ${r.filePath}` }
    } catch (e) {
      return { ok: false, message: String((e as Error).message ?? e) }
    }
  })
  ipcMain.handle(IPC.pickPack, async () => {
    const r = await dlgOpen({
      title: 'Sorta 공유 파일 불러오기',
      properties: ['openFile'],
      filters: [{ name: 'Sorta 공유 파일', extensions: ['sortapack'] }]
    })
    return r.canceled ? null : r.filePaths[0]
  })
  ipcMain.handle(IPC.previewPack, (_e, f: string, o: { overwrite: boolean; learned: boolean }) => core.previewPack(f, o))
  // A file with pictures: games / characters and every picture's 분류 결과.
  ipcMain.handle(IPC.restorePack, async (_e, f: string, o: { overwrite: boolean; learned: boolean }) => {
    const r = await summarize(core.runRestore(f, o).done, (x) => restoredMessage(x).replace('분류 정보 파일', '불러오기 완료'))
    learnRefreshSoon(500)
    return r
  })
  ipcMain.handle(IPC.writeLibraryFile, async () => {
    try {
      return (await core.writeLibFile(opts.appVersion))
        ? { ok: true, message: '분류 정보 파일을 저장했습니다' }
        : { ok: false, message: '정리 폴더가 없거나 분류 정보 파일 저장이 꺼져 있습니다' }
    } catch (e) {
      return { ok: false, message: String((e as Error).message ?? e) }
    }
  })
  ipcMain.handle(IPC.importPack, async (_e, f: string, o: { overwrite: boolean; learned: boolean }) => {
    try {
      const p = await core.importPack(f, o)
      changed()
      learnRefreshSoon(500) // compare the library with the new references; organized pictures follow
      return {
        ok: true,
        message: `불러오기 완료 · 새 캐릭터 ${p.newCharacters}명 · 새 소속 ${p.newAffiliations}개${p.learnedCharacters ? ` · 학습 ${p.learnedCharacters}명` : ''} · Ctrl+Z로 되돌리기`
      }
    } catch (e) {
      return { ok: false, message: String((e as Error).message ?? e) }
    }
  })
  ipcMain.handle(IPC.duplicates, () => core.duplicates())
  ipcMain.handle(IPC.trash, async (_e, ids: number[]) => {
    const r = await summarize(core.runTrash(ids, (p) => shell.trashItem(p)).done, (x) =>
      `${x.trashed}장 삭제${x.failed.length ? ` · ${x.failed.length}장 실패 (${x.failed[0]})` : ''} · 휴지통(NAS 그림은 정리 폴더의 삭제됨 폴더)에서 되살릴 수 있습니다`
    )
    learnRefreshSoon() // confirmed pictures may be gone → references change
    return r
  })
  ipcMain.handle(IPC.sourceCount, (_e, dir: string) => core.sourceImages(dir).length)
  ipcMain.handle(IPC.removeSource, async (_e, dir: string) => {
    const r = await summarize(core.runRemoveSource(dir).done, (x) =>
      `라이브러리에서 ${x.trashed}장을 뺐습니다${x.failed.length ? ` · ${x.failed.length}장 실패` : ''}`
    )
    learnRefreshSoon() // confirmed pictures may be gone → references change
    return r
  })
  ipcMain.handle(IPC.imageSearch, (_e, p: string) => imageSearch(p))
  ipcMain.handle(IPC.setAside, (_e, ids: number[]) =>
    summarize(core.runSetAside(ids).done, (r) => `${r.moved}장을 정리 폴더의 "중복" 폴더로 옮겼습니다${r.failed.length ? ` · ${r.failed.length}장 실패` : ''} · Ctrl+Z로 되돌리기`)
  )
  ipcMain.handle(IPC.notDuplicate, collect((ids: number[]) => core.notDuplicate(ids)))
  // Only images Sorta knows can be copied.
  ipcMain.handle(IPC.copyImage, async (_e, p: string) => {
    if (!core.db.prepare('SELECT 1 FROM images WHERE path = ?').get(p)) return false
    let img = nativeImage.createFromPath(p) // PNG / JPEG
    if (img.isEmpty()) {
      // webp / avif / gif …: decode with sharp (first frame) → PNG
      try {
        const sharp = (await import('sharp')).default
        img = nativeImage.createFromBuffer(await sharp(p, { animated: false }).png().toBuffer())
      } catch {
        return false
      }
    }
    if (img.isEmpty()) return false
    clipboard.writeImage(img)
    return true
  })
  ipcMain.handle(IPC.images, (_e, f: LibraryFilter) => core.libraryImages(f))
  ipcMain.handle(IPC.showInFolder, (_e, p: string) => shell.showItemInFolder(p))
  // Edits: each refreshes the library views. Those that change the
  // references (confirmed characters, merges) also re-compare the library.
  const mutate =
    <A extends unknown[], R>(fn: (...a: A) => R) =>
    (_e: unknown, ...a: A): R => {
      const r = fn(...a)
      changed()
      return r
    }
  const mutateRefs =
    <A extends unknown[], R>(fn: (...a: A) => R) =>
    (_e: unknown, ...a: A): R => {
      const r = fn(...a)
      changed()
      learnRefreshSoon() // confirmations become references
      return r
    }
  ipcMain.handle(IPC.reviewQueue, (_e, k: ReviewKind) => core.reviewQueue(k))
  ipcMain.handle(IPC.orgChart, (_e, s: string) => core.orgChart(s))
  ipcMain.handle(IPC.addAffiliation, mutate((s: string, n: string, p: number | null) => core.addAffiliation(s, n, p)))
  ipcMain.handle(IPC.renameAffiliation, mutate((id: number, n: string) => core.renameAffiliation(id, n)))
  ipcMain.handle(IPC.deleteAffiliation, mutate((id: number) => core.deleteAffiliation(id)))
  ipcMain.handle(IPC.moveAffiliation, mutate((id: number, p: number | null, i?: number) => core.moveAffiliation(id, p, i)))
  ipcMain.handle(IPC.placeCharacters, mutate((ids: number[], a: number | null) => core.placeCharacters(ids, a)))
  ipcMain.handle(IPC.setWiki, mutate((s: string, w: string | null) => core.setWiki(s, w)))
  ipcMain.handle(IPC.applyAffiliations, mutate((s: string, items: { characterId: number; path: string[] }[]) => core.applyAffiliations(s, items)))
  ipcMain.handle(IPC.orgImportLink, (_e, s: string, url: string) => core.orgImportLink(s, url).done)
  ipcMain.handle(IPC.orgImportImage, (_e, s: string, data: Uint8Array, name: string, tr: boolean) => core.orgImportImage(s, Buffer.from(data), name, tr).done)
  ipcMain.handle(IPC.orgImportApply, (_e, s: string, src: string, tree: OrgImportNode[], tr: boolean) => {
    const r = core.orgImportApply(s, src, tree, tr)
    changed()
    void reorganizeJob() // folder names follow the new places / names
    return r
  })
  ipcMain.handle(IPC.gameDataSite, (_e, s: string) => core.gameDataSite(s))
  ipcMain.handle(IPC.namesFromGameData, (_e, s: string) => core.namesFromGameData(s).done)
  ipcMain.handle(IPC.namesFromRoster, (_e, s: string, data: Uint8Array, name: string) => core.namesFromRoster(s, Buffer.from(data), name).done)
  ipcMain.handle(IPC.namesForTitles, () => core.namesForTitles().done)
  ipcMain.handle(IPC.namesForSmallGames, (_e, max: number) => core.namesForSmallGames(max).done)
  ipcMain.handle(IPC.applyNames, (_e, ch: NameChange[], src: string) => {
    const n = core.applyNames(ch, src)
    changed()
    void reorganizeJob() // organized folders take the new names
    return n
  })
  ipcMain.handle(IPC.wikiLookup, (_e, s: string, ids?: number[]) => core.wikiLookup(s, ids).done)
  // Wiki pages open in the user's browser (https only).
  ipcMain.handle(IPC.openUrl, (_e, u: string) => {
    if (/^https:\/\//.test(u)) void shell.openExternal(u)
  })
  ipcMain.handle(IPC.renameCharacter, mutate((id: number, n: string) => core.renameCharacter(id, n)))
  ipcMain.handle(IPC.setSystemName, mutate((id: number, n: string) => core.setSystemName(id, n)))
  ipcMain.handle(IPC.setAliases, mutate((id: number, a: string[]) => core.setAliases(id, a)))
  ipcMain.handle(IPC.setSeries, mutate((ids: number[], s: string) => core.setSeries(ids, s)))
  ipcMain.handle(IPC.setAffiliation, mutate((ids: number[], n: string | null) => core.setAffiliation(ids, n)))
  ipcMain.handle(IPC.mergeCharacters, mutateRefs((f: number[], i: number) => core.mergeCharacters(f, i)))
  ipcMain.handle(IPC.confirmCharacters, mutateRefs((i: number[], c: number[]) => core.confirmCharacters(i, c)))
  ipcMain.handle(IPC.addCharacter, mutateRefs((i: number, c: number) => core.addCharacter(i, c)))
  ipcMain.handle(IPC.markOther, mutateRefs((i: number[], o?: boolean) => core.markOther(i, !!o)))
  ipcMain.handle(IPC.markGroup, mutateRefs((i: number[], s: string | null) => core.markGroup(i, s)))
  ipcMain.handle(IPC.setRating, mutate((i: number[], r: Exclude<Rating, 'unknown'>) => core.setRating(i, r)))
  ipcMain.handle(IPC.createCharacter, (_e, n: string, s: string) => core.createCharacter(n, s))
  ipcMain.handle(IPC.searchCharacters, (_e, q: string) => core.searchCharacters(q))
  ipcMain.handle(IPC.characterFromTag, (_e, t: string) => core.characterFromTag(t))
  ipcMain.handle(IPC.seriesNames, () => core.seriesNames())
  ipcMain.handle(IPC.undo, async () => {
    const r = await core.undo()
    changed()
    learnRefreshSoon()
    return r
  })
  ipcMain.handle(IPC.redo, async () => {
    const r = await core.redo()
    changed()
    learnRefreshSoon()
    return r
  })
  ipcMain.handle(IPC.learnRefresh, () => learnRefreshJob())
  ipcMain.handle(IPC.learnPlan, (_e, t: string) => {
    cfDismissed = false // the user asked again: the check window may open again
    return core.learnPlan(t).done
  })
  ipcMain.handle(IPC.learn, (_e, tags: string[]) => learnJob(tags))
  ipcMain.handle(IPC.learnFolder, async (_e, dir: string, id: number) => {
    const r = await summarize(core.runLearnFolder(dir, id).done, (x) =>
      x === null
        ? '캐릭터 학습 모델이 없습니다. 설정 → 모델에서 받으세요.'
        : `직접 학습: 새 참고 그림 ${x.added}장 (전체 ${x.total}장)${x.known ? ` · 이미 학습한 그림 ${x.known}장` : ''}${x.failed ? ` · 읽지 못한 그림 ${x.failed}장` : ''}`
    )
    if (r.ok) void learnRefreshJob()
    return r
  })
  ipcMain.handle(IPC.booruTags, (_e, q: string) => core.searchBooruTags(q))
  ipcMain.handle(IPC.learned, () => core.learned())
  ipcMain.handle(IPC.forgetLearned, async (_e, id: number) => {
    core.forgetLearned(id)
    await learnRefreshJob()
  })
  ipcMain.handle(IPC.games, () => core.games())
  core.queue.onProgress((e) => send(IPC.progress, e))
}


// ---- data-folder lock (one app at a time) ----

const lockFile = (): string => join(opts.dataDir, 'sorta.lock')
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}
function takeLock(): SortaStatus {
  mkdirSync(opts.dataDir, { recursive: true })
  try {
    const l = JSON.parse(readFileSync(lockFile(), 'utf8')) as { pid: number; app: string }
    if (l.pid !== process.pid && alive(l.pid)) return { ready: false, lockedBy: l.app }
  } catch {
    // no lock / unreadable → free
  }
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, app: opts.appName }))
  return { ready: true }
}

// Set up the IPC; open the data folder unless another app holds it (the
// renderer then shows "used by …" with a retry). Call once, after app ready.
export function initSorta(o: SortaHostOptions): SortaStatus {
  opts = o
  ipcMain.handle(IPC.status, () => (status.ready ? status : open()))
  ipcMain.handle(IPC.retryLock, () => (status.ready ? status : open()))
  ipcMain.handle(IPC.start, () => startSorta())
  // The image protocol is there from the start (a handler added only once
  // the data folder opens missed the first images in an embedding frame).
  handleImages()
  return o.lazy ? status : open()
}

let opened = false
function open(): SortaStatus {
  status = takeLock()
  if (!status.ready || opened) return status
  try {
    core = new SortaCore(opts.dataDir)
  } catch (e) {
    releaseLock()
    // A newer Sorta (standalone or in Halftone) made this data: don't touch it.
    if (e instanceof NewerDataError) return (status = { ready: false, newerData: true })
    throw e
  }
  opened = true
  registerIpc()
  setBrowserGet(booruBrowserGet)
  return status
}

export const sortaCore = (): SortaCore | null => (status.ready ? core : null)

// Background work once the Sorta screen is shown (idempotent): watch folders
// and the start-up jobs. Deleted / moved files are picked up here (라이브러리
// 갱신) and when the user presses 갱신 — not after every delete.
let started = false
export function startSorta(): void {
  if (!status.ready || started) return
  started = true
  restartWatch()
  void libFileCheck()
    .then(() => mobileCheck())
    .then(async () => {
      if (!core.settings().sourceDirs.length) return
      const r = await refreshJob()
      if (!r.ok) send(IPC.toast, { ...r, message: `라이브러리 갱신: ${r.message}` })
    })
  libTimer = setInterval(libTick, 15_000)
  // Results were reset for a pipeline fix → re-classify in the background
  // (progress shows in the status bar; cancellable).
  void summarize(core.runFileStats().done, () => '') // images imported before sizes were kept
  const trim = core.runTrimCamie()
  if (trim) void summarize(trim.done, () => '')
  void core.models().then(async (m) => {
    const has = (id: ModelId): boolean => !!m.find((x) => x.id === id)?.installed
    // The small character → game table comes with the main tagger.
    if (has('wd') && !has('series')) {
      await summarize(core.downloadModel('series').done, () => '')
      void redecideJob()
    }
    if (core.resetOnStart && has('wd')) void classifyJob()
    else if (core.redecideOnStart) void redecideJob()
  })
}

export function closeSorta(): void {
  for (const w of watchers) w.close()
  if (libTimer) clearInterval(libTimer)
  if (!status.ready) return
  try {
    core.writeLibFileSync(opts.appVersion) // changes since the last write
  } catch {
    /* folder gone — the next start writes it */
  }
  core.close()
  releaseLock()
}

function releaseLock(): void {
  try {
    const l = JSON.parse(readFileSync(lockFile(), 'utf8')) as { pid: number }
    if (l.pid === process.pid) unlinkSync(lockFile())
  } catch {
    // already gone
  }
}
