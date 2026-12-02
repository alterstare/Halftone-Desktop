// Sorta engine entry. Pure Node (no Electron imports) so the standalone app,
// Halftone and the tests all drive the same code.
import { existsSync, mkdirSync, promises as fsp } from 'fs'
import { join } from 'path'
import type {
  CharacterHit,
  ClusterResult,
  ManagedCharacter,
  OrganizePlan,
  PackExportOptions,
  PackPreview,
  DupGroup,
  RatingPick,
  OrgChart,
  OrgImportNode,
  OrgImportPreview,
  NameChange,
  NamePlan,
  WikiLookupResult,
  GameOption,
  LearnedCharacter,
  LearnPlanInfo,
  ImageItem,
  LibraryFilter,
  LibraryTree,
  ModelId,
  ModelInfo,
  Rating,
  ReviewItem,
  ReviewKind,
  Settings,
  UndoResult
} from '../shared/types'
import { openDb, schemaVersion } from './db'
import type { Db } from './db'
import { seriesIdByName, shown } from './names'
import { loadSettings, saveSettings } from './settings'
import { CancelledError, JobQueue } from './queue'
import { ActionLog } from './actionLog'
import type { Tagger } from './ml/types'
import { CAMIE_SPEC, CCIP_SPEC, MODEL_SPECS, PIXAI_SPEC, TAGGER_SPEC, deleteModel, downloadModel, modelStatus } from './ml/models'
import type { AssistTagger } from './ml/assist'
import { importImages } from './pipeline/importer'
import type { ImportResult } from './pipeline/importer'
import { assistPending, classifyPending, redecideAll, trimStoredCamie } from './pipeline/classify'
import type { ClassifyResult, DecideOptions } from './pipeline/classify'
import { fillFileStats, libraryFolders, libraryTree, listImages } from './library'
import * as collect from './collect'
import * as dupes from './dupes'
import * as pack from './pack'
import * as libfile from './libfile'
import * as mobile from './mobile'
import type { MobileResult } from './mobile'
import type { RestoreResult } from './libfile'
import type { GrayLoader } from './dupes'
import * as review from './review'
import * as organize from './organize'
import * as manage from './manage'
import { unknownClusters } from './cluster'
import * as org from './org'
import * as wiki from './pipeline/wiki'
import * as orgImport from './orgImport'
import * as koNames from './koNames'
import type { JsonGet } from './pipeline/wiki'
import * as booru from './pipeline/booru'
import { learnFolder } from './pipeline/folderLearn'
import type { FolderLearnResult } from './pipeline/folderLearn'
import { stopTunnel } from './pipeline/booruNet'
import { embedImages, imagesToEmbed, matchImages, refreshUserRefs } from './pipeline/knn'
import { sourceImageIds, trashFor, trashImages } from './trash'
import { pruneMissing } from './refresh'
import type { RefreshResult } from './refresh'
import type { TrashFn } from './trash'
import type { LearnModels } from './pipeline/knn'
import { displayName } from './pipeline/tags'
import { buildVocab, searchVocab } from './pipeline/vocab'
import type { VocabEntry } from './pipeline/vocab'
import { ensureCharacter } from './pipeline/classify'

// Bump when classification output changes meaning (forces a re-tag on start).
// 2: tagger pre-processing fix (inputs were cropped/garbled).
// 3: also drop the stale automatic labels left by rev 1 and re-tag on start.
// 4: per-tag decisions (no 1st/2nd margin), ignored tags, autoAccept 0.75.
// 5: store raw tagger scores (tag_json) for instant re-decisions.
// 6: game table + assist results stored with the scores.
// 7: outfit versions merge with / nest under their base character.
// 8/9: fix version links (a single "(game)" group is not a version).
// 10: R-18 = explicit only; questionable joins 민감 (re-decided from stored scores).
export const PIPELINE_REV = 10

export interface CorePaths {
  dataDir: string
  dbPath: string
  thumbsDir: string
  modelsDir: string
}

export interface CoreOptions {
  // Override how the tagger is created (tests inject a mock).
  taggerFactory?: (modelsDir: string, useGpu: boolean) => Promise<Tagger>
  assistFactory?: () => Promise<AssistTagger[]>
  learnFactory?: () => Promise<LearnModels>
  seriesMap?: Map<string, string>
  wikiGet?: JsonGet // tests answer wiki requests
  wikiGapMs?: number
  vocabTags?: string[] // tests: what the taggers know
  grayLoader?: GrayLoader // tests: 64×64 grays for the duplicate detail check
}

export class SortaCore {
  readonly db: Db
  readonly queue = new JobQueue(1)
  readonly log: ActionLog
  readonly paths: CorePaths
  private tagger: Promise<Tagger> | null = null
  private assist: Promise<AssistTagger[]> | null = null
  private seriesMap: Promise<Map<string, string>> | null = null
  // True when the stored results predate the current pipeline and were reset
  // on this start (the shell then re-runs classification).
  resetOnStart = false
  // Decision rules changed but stored scores are still valid → re-decide on start.
  redecideOnStart = false
  private taggerKey = ''

  // dataDir ':memory:' → in-memory DB, no folders (tests).
  constructor(
    dataDir: string,
    private opts: CoreOptions = {}
  ) {
    const mem = dataDir === ':memory:'
    this.paths = {
      dataDir,
      dbPath: mem ? ':memory:' : join(dataDir, 'sorta.db'),
      thumbsDir: mem ? '' : join(dataDir, 'thumbs'),
      modelsDir: mem ? '' : join(dataDir, 'models')
    }
    if (!mem) {
      for (const d of [dataDir, this.paths.thumbsDir, this.paths.modelsDir]) mkdirSync(d, { recursive: true })
    }
    this.db = openDb(this.paths.dbPath)
    this.log = new ActionLog(this.db)
    review.registerReviewUndo(this.log, this.db)
    organize.registerOrganizeUndo(this.log, this.db)
    manage.registerManageUndo(this.log, this.db)
    org.registerOrgUndo(this.log, this.db)
    koNames.registerNamesUndo(this.log, this.db)
    collect.registerCollectUndo(this.log, this.db)
    dupes.registerDupUndo(this.log, this.db)
    pack.registerPackUndo(this.log, this.db)
    libfile.registerRestoreUndo(this.log, this.db)
    this.checkPipelineRev()
  }

  // Results from an older (buggy) pipeline revision are re-queued for the
  // tagger once. User decisions survive (applyTagResult keeps them).
  private checkPipelineRev(): void {
    const row = this.db.prepare("SELECT value_json FROM settings WHERE key = 'pipelineRev'").get() as
      | { value_json: string }
      | undefined
    const rev = row ? Number(JSON.parse(row.value_json)) : 0
    if (rev === PIPELINE_REV) return
    if (rev < 5) {
      this.markAllForReclassify()
      this.resetOnStart = !!this.db.prepare('SELECT 1 FROM images WHERE classified_at IS NULL LIMIT 1').get()
    } else if (rev < PIPELINE_REV) this.redecideOnStart = true // stored scores still valid
    this.db
      .prepare("INSERT INTO settings (key, value_json) VALUES ('pipelineRev', ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json")
      .run(JSON.stringify(PIPELINE_REV))
  }

  // Queue every image for the tagger again. Old automatic results are dropped
  // right away (so stale labels don't linger until the re-run); anything the
  // user decided is kept.
  markAllForReclassify(): number {
    return this.db.transaction(() => {
      this.db.prepare("DELETE FROM image_characters WHERE source = 'auto'").run()
      return this.db.prepare('UPDATE images SET classified_at = NULL WHERE classified_at IS NOT NULL').run().changes
    })()
  }

  get schemaVersion(): number {
    return schemaVersion(this.db)
  }

  settings(): Settings {
    return loadSettings(this.db)
  }

  saveSettings(patch: Partial<Settings>): Settings {
    const s = saveSettings(this.db, patch)
    if (patch.useGpu !== undefined || patch.assistMode !== undefined) this.resetModels() // reload with the new provider / set
    return s
  }

  // ---- models ----

  async models(): Promise<ModelInfo[]> {
    const ids: ModelId[] = ['wd', 'series', 'pixai', 'camie', 'ccip']
    return Promise.all(ids.map((id) => modelStatus(this.paths.modelsDir, MODEL_SPECS[id])))
  }

  downloadModel(id: ModelId): { id: number; done: Promise<void> } {
    const spec = MODEL_SPECS[id]
    return this.queue.add(`모델 받기 · ${spec.label}`, async (ctx) => {
      await downloadModel(this.paths.modelsDir, spec, ctx)
      this.resetModels()
    })
  }

  async deleteModel(id: ModelId): Promise<void> {
    this.resetModels()
    // PixAI's tag list is also the character → game table: keep it.
    await deleteModel(this.paths.modelsDir, MODEL_SPECS[id], id === 'pixai' ? ['pixai-tags.csv'] : [])
  }

  private resetModels(): void {
    this.learnModels = null
    this.tagger = null
    this.assist = null
    this.seriesMap = null
    this.vocab = null
  }

  private async getTagger(): Promise<Tagger | null> {
    const useGpu = this.settings().useGpu
    const key = `${useGpu}`
    if (this.tagger && this.taggerKey === key) return this.tagger
    if (!this.opts.taggerFactory && !(await modelStatus(this.paths.modelsDir, TAGGER_SPEC)).installed) return null
    this.taggerKey = key
    const make =
      this.opts.taggerFactory ??
      (async (dir: string, gpu: boolean): Promise<Tagger> => (await import('./ml/wdTagger')).WdTagger.load(dir, gpu))
    this.tagger = make(this.paths.modelsDir, useGpu)
    this.tagger.catch(() => (this.tagger = null))
    return this.tagger
  }

  // Assist models for the current mode that are installed (loaded once).
  private async getAssist(): Promise<AssistTagger[]> {
    if (this.opts.assistFactory) return this.opts.assistFactory()
    const s = this.settings()
    if (s.assistMode === 'none') return []
    if (!this.assist) {
      this.assist = (async () => {
        const { PixaiTagger, CamieTagger } = await import('./ml/assist')
        const out: AssistTagger[] = []
        if ((await modelStatus(this.paths.modelsDir, PIXAI_SPEC)).installed) out.push(await PixaiTagger.load(this.paths.modelsDir, s.useGpu))
        if ((await modelStatus(this.paths.modelsDir, CAMIE_SPEC)).installed) out.push(await CamieTagger.load(this.paths.modelsDir, s.useGpu))
        return out
      })()
      this.assist.catch(() => (this.assist = null))
    }
    return this.assist
  }

  private async getSeriesMap(): Promise<Map<string, string>> {
    if (this.opts.seriesMap) return this.opts.seriesMap
    if (!this.seriesMap) this.seriesMap = (await import('./ml/assist')).loadSeriesMap(this.paths.modelsDir)
    return this.seriesMap
  }

  private async decideOptions(): Promise<DecideOptions> {
    const s = this.settings()
    return { t: s.thresholds, ignored: s.ignoredCharacterTags, assistMode: s.assistMode, seriesMap: await this.getSeriesMap() }
  }

  // ---- pipeline jobs ----

  runImport(): { id: number; done: Promise<ImportResult> } {
    return this.queue.add('가져오기', (ctx) => {
      const s = this.settings()
      return importImages(
        this.db,
        { sourceDirs: s.sourceDirs, exclude: [s.organizeDir], thumbsDir: this.paths.thumbsDir, dupDistance: s.thresholds.dupDistance, organizeDir: s.organizeDir },
        ctx
      )
    })
  }

  // Tag every unclassified image. Resolves null when no model is installed.
  runClassify(): { id: number; done: Promise<ClassifyResult | null> } {
    return this.queue.add('분류', async (ctx) => {
      const tagger = await this.getTagger()
      if (!tagger) return null
      return classifyPending(this.db, { wd: tagger, assist: () => this.getAssist() }, await this.decideOptions(), ctx)
    })
  }

  // Ask the assist models about already-classified images that are still open
  // (after turning assist on or installing an assist model).
  runAssist(): { id: number; done: Promise<number> } {
    return this.queue.add('보조 모델 확인', async (ctx) => {
      const tagger = await this.getTagger()
      if (!tagger) return 0
      return assistPending(this.db, { wd: tagger, assist: () => this.getAssist() }, await this.decideOptions(), ctx)
    })
  }

  // Thresholds / ignored tags / assist mode / game table changed → re-decide
  // from stored scores.
  runRedecide(): { id: number; done: Promise<number> } {
    return this.queue.add('기준 다시 적용', async (ctx) => redecideAll(this.db, await this.decideOptions(), ctx))
  }

  // ---- review (user decisions; each is one undo step) ----

  reviewQueue(kind: ReviewKind): ReviewItem[] {
    return review.reviewQueue(this.db, kind, this.settings().thresholds.reviewMin)
  }

  confirmCharacters(imageIds: number[], characterIds: number[]): void {
    review.confirmCharacters(this.db, this.log, imageIds, characterIds)
  }

  addCharacter(imageId: number, characterId: number): void {
    review.addCharacter(this.db, this.log, imageId, characterId)
  }

  markGroup(imageIds: number[], series: string | null = null): void {
    review.markGroup(this.db, this.log, imageIds, series)
  }

  markOther(imageIds: number[], original = false): void {
    review.markOther(this.db, this.log, imageIds, original)
  }

  setRating(imageIds: number[], rating: Exclude<Rating, 'unknown'>): void {
    review.setRating(this.db, this.log, imageIds, rating)
  }

  createCharacter(name: string, series: string): number {
    return review.createCharacter(this.db, name, series)
  }

  // Library characters first, then characters the taggers know but the
  // library doesn't have yet (picking one creates it — characterFromTag).
  async searchCharacters(q: string): Promise<CharacterHit[]> {
    const own = review.searchCharacters(this.db, q)
    const have = new Set(
      (this.db.prepare('SELECT danbooru_tag AS t FROM characters WHERE danbooru_tag IS NOT NULL').all() as { t: string }[]).map((r) => r.t)
    )
    for (const t of this.settings().ignoredCharacterTags) have.add(t)
    const more = searchVocab(await this.getVocab(), q, have).map((e) => ({ id: 0, name: e.name, series: e.series, n: 0, tag: e.tag }))
    return [...own, ...more]
  }

  // A model-known character → a library character (created once, with its
  // game from the character → game table; outfit versions link to the base).
  async characterFromTag(tag: string): Promise<CharacterHit> {
    const id = ensureCharacter(this.db, tag, await this.getSeriesMap())
    const r = this.db
      .prepare(`SELECT ${shown('c')} AS name, ${shown('s')} AS series FROM characters c JOIN series s ON s.id = c.series_id WHERE c.id = ?`)
      .get(id) as { name: string; series: string }
    return { id, name: r.name, series: r.series, n: 0 }
  }

  private vocab: VocabEntry[] | null = null
  private async getVocab(): Promise<VocabEntry[]> {
    if (!this.vocab) {
      const tags = this.opts.vocabTags ?? (await booru.knownVocab(this.paths.modelsDir, true, true))
      this.vocab = buildVocab(tags, await this.getSeriesMap())
    }
    return this.vocab
  }

  seriesNames(): string[] {
    return review.seriesNames(this.db)
  }

  async undo(): Promise<UndoResult> {
    const a = await this.log.undo()
    return { ok: true, label: a ? ((a.payload as { label?: string }).label ?? a.type) : null }
  }

  // Put back what the last undo reverted (this session only).
  async redo(): Promise<UndoResult> {
    return { ok: true, label: await this.log.redo() }
  }

  // ---- character learning (Phase 3) ----

  private learnModels: Promise<LearnModels> | null = null

  private async getLearnModels(): Promise<LearnModels | null> {
    if (this.opts.learnFactory) return this.opts.learnFactory()
    if (!(await modelStatus(this.paths.modelsDir, CCIP_SPEC)).installed) return null
    if (!this.learnModels) {
      const gpu = this.settings().useGpu
      this.learnModels = (async () => {
        const { CcipEmbedder, PersonDetector } = await import('./ml/ccip')
        const [feat, person] = CCIP_SPEC.files.map((f) => join(this.paths.modelsDir, f.file))
        return { embedder: await CcipEmbedder.load(feat, gpu), detector: await PersonDetector.load(person, gpu) }
      })()
      this.learnModels.catch(() => (this.learnModels = null))
    }
    return this.learnModels
  }

  // Vectors for confirmed / open images → rebuild user references → compare
  // open images with the learned characters.
  runLearnRefresh(): { id: number; done: Promise<{ embedded: number; refs: number } | null> } {
    // background: never blocks the app or other jobs (they go first)
    return this.queue.add('학습한 캐릭터 비교', async (ctx) => {
      const sig = await this.learnInputs()
      const m = await this.getLearnModels()
      if (!m) {
        this.learnSig = sig
        return null
      }
      const embedded = await embedImages(this.db, m, imagesToEmbed(this.db), ctx)
      if (ctx.signal.aborted) throw new CancelledError() // made way for another job: starts over later
      const refs = await refreshUserRefs(this.db)
      await matchImages(this.db, await this.decideOptions(), ctx)
      if (ctx.signal.aborted) throw new CancelledError()
      this.learnSig = sig
      return { embedded, refs }
    }, { background: true })
  }

  // What the comparison depends on: pictures still to embed, the user's
  // confirmations (→ references), learned references, the model, the
  // thresholds. Unchanged since the last run → comparing again changes nothing.
  private learnSig = ''
  private async learnInputs(): Promise<string> {
    const q = (sql: string): unknown => this.db.prepare(sql).get()
    return JSON.stringify([
      imagesToEmbed(this.db).length,
      q(`SELECT COUNT(*) n, SUM(image_id) i, SUM(character_id) c FROM image_characters
         WHERE source = 'user' AND status = 'confirmed' AND character_id IS NOT NULL`),
      q("SELECT COUNT(*) n, SUM(character_id) c FROM refs WHERE source = 'booru'"),
      (await modelStatus(this.paths.modelsDir, CCIP_SPEC)).installed,
      await this.decideOptions()
    ])
  }
  async learnRefreshNeeded(): Promise<boolean> {
    return (await this.learnInputs()) !== this.learnSig
  }

  // Checks each candidate's usable picture count → runs as a job (progress).
  learnPlan(seriesTag: string): { id: number; done: Promise<LearnPlanInfo> } {
    return this.queue.add('학습할 캐릭터 확인', async (ctx) => {
      const s = this.settings()
      if (!s.allowWebLookup) throw new Error('설정에서 "외부 조회 허용"을 켜야 학습할 수 있습니다')
      ctx.step?.('태거가 아는 캐릭터 목록 읽는 중')
      const known = await booru.knownVocab(this.paths.modelsDir, s.assistMode !== 'none', s.assistMode === 'pixai+camie')
      const src = await this.booruSource((host) => ctx.step?.(`출처 확인 · ${host} 접속 확인 중`))
      const plan = await booru.planGame(src, this.db, seriesTag, known, s.ignoredCharacterTags, await this.getSeriesMap(), s.learnMinPosts, ctx)
      return { ...plan, source: new URL(src.base).hostname }
    })
  }

  runLearn(tags: string[]): { id: number; done: Promise<{ characters: number; refs: number; skipped: string[]; failed: string[] } | null> } {
    return this.queue.add('캐릭터 학습', async (ctx) => {
      const s = this.settings()
      if (!s.allowWebLookup) throw new Error('설정에서 "외부 조회 허용"을 켜야 학습할 수 있습니다')
      ctx.step?.('학습 모델 불러오는 중')
      const m = await this.getLearnModels()
      if (!m) return null
      const src = await this.booruSource((host) => ctx.step?.(`출처 확인 · ${host} 접속 확인 중`))
      return booru.learnTags(src, this.db, tags, m, await this.getSeriesMap(), s.learnPerCharacter, s.learnMinPosts, ctx)
    })
  }

  // 직접 학습 (no outside lookup: the pictures are the user's own).
  runLearnFolder(dir: string, characterId: number): { id: number; done: Promise<FolderLearnResult | null> } {
    return this.queue.add('직접 학습', async (ctx) => {
      ctx.step?.('학습 모델 불러오는 중')
      const m = await this.getLearnModels()
      if (!m) return null
      return learnFolder(this.db, characterId, dir, m, ctx)
    })
  }

  async searchBooruTags(q: string): Promise<{ name: string; post_count: number }[]> {
    if (!this.settings().allowWebLookup) return []
    return booru.searchTags(await this.booruSource(), q)
  }

  // The chosen source when reachable, else the next of Danbooru → Gelbooru
  // (with an API key) → Safebooru. Checked once per session.
  private sourceCheck: Promise<booru.BooruSource> | null = null
  private sourceKey = ''
  private booruSource(onTry?: (host: string) => void): Promise<booru.BooruSource> {
    const s = this.settings()
    const key = `${s.booruSource}:${s.learnSensitive}:${s.gelbooruUserId}:${s.gelbooruApiKey}`
    if (!this.sourceCheck || this.sourceKey !== key) {
      this.sourceKey = key
      this.sourceCheck = (async () => {
        const tries: booru.BooruSource[] = []
        if (s.booruSource === 'danbooru') tries.push(booru.DANBOORU(s.learnSensitive))
        if (s.booruSource !== 'safebooru' && s.gelbooruUserId.trim() && s.gelbooruApiKey.trim())
          tries.push(booru.GELBOORU(s.learnSensitive, s.gelbooruUserId.trim(), s.gelbooruApiKey.trim()))
        for (const src of tries) {
          onTry?.(new URL(src.base).hostname)
          if (await booru.reachable(src)) return src
        }
        return booru.SAFEBOORU
      })()
    }
    return this.sourceCheck
  }

  learned(): LearnedCharacter[] {
    return this.db
      .prepare(
        `SELECT l.character_id AS characterId, ${shown('c')} AS name, ${shown('s')} AS series, l.tag, l.refs, l.learned_at AS learnedAt,
           (SELECT COUNT(*) FROM refs r WHERE r.character_id = l.character_id AND r.source = 'user') AS userRefs
         FROM learned l JOIN characters c ON c.id = l.character_id JOIN series s ON s.id = c.series_id
         ORDER BY series COLLATE NOCASE, name COLLATE NOCASE`
      )
      .all() as LearnedCharacter[]
  }

  forgetLearned(characterId: number): void {
    this.db.prepare("DELETE FROM refs WHERE character_id = ? AND source = 'booru'").run(characterId)
    this.db.prepare('DELETE FROM learned WHERE character_id = ?').run(characterId)
  }

  // Games to offer for "게임 학습": known series with their danbooru tag.
  async games(): Promise<GameOption[]> {
    const out = new Map<string, string>()
    for (const r of this.db.prepare('SELECT COALESCE(display_name, name) AS name, danbooru_copyright_tag AS t FROM series WHERE danbooru_copyright_tag IS NOT NULL').all() as {
      name: string
      t: string
    }[])
      out.set(r.t, r.name)
    for (const ip of new Set((await this.getSeriesMap()).values())) if (!out.has(ip)) out.set(ip, displayName(ip))
    return [...out].map(([tag, name]) => ({ tag, name })).sort((a, b) => a.name.localeCompare(b.name))
  }

  // ---- organizing (Phase 4) ----

  organizePlan(): OrganizePlan {
    return organize.planOrganize(this.db, this.settings())
  }

  // Move every settled image into the organize folder (one undo step).
  runOrganize(): { id: number; done: Promise<{ moved: number; failed: { path: string; error: string }[] }> } {
    return this.queue.add('폴더 정리', async (ctx) => {
      const plan = organize.planOrganize(this.db, this.settings())
      return organize.executeMoves(this.db, this.log, plan.moves, ctx)
    })
  }

  // Images organized before follow their (changed) classification. Not an
  // undo step of its own: undoing the classification moves them back again.
  runReorganize(): { id: number; done: Promise<{ moved: number; failed: { path: string; error: string }[] }> } {
    return this.queue.add('정리 폴더 갱신', async (ctx) => {
      const plan = organize.planOrganize(this.db, this.settings(), true)
      return organize.executeMoves(this.db, null, plan.moves, ctx, '정리 폴더 갱신')
    })
  }

  // ---- character management (Phase 4; each change is one undo step) ----

  characters(): ManagedCharacter[] {
    return manage.listCharacters(this.db)
  }
  affiliations(series: string): string[] {
    return manage.affiliationNames(this.db, series)
  }
  renameCharacter(id: number, name: string): void {
    manage.renameCharacter(this.db, this.log, id, name)
  }
  setSystemName(id: number, name: string): void {
    manage.setSystemName(this.db, this.log, id, name)
  }
  setAliases(id: number, aliases: string[]): void {
    manage.setAliases(this.db, this.log, id, aliases)
  }
  setSeries(ids: number[], series: string): void {
    manage.setSeries(this.db, this.log, ids, series)
  }
  setAffiliation(ids: number[], name: string | null): void {
    manage.setAffiliation(this.db, this.log, ids, name)
  }
  mergeCharacters(from: number[], into: number): void {
    manage.mergeCharacters(this.db, this.log, from, into)
  }

  // ---- 소속 조직도 (each change is one undo step) ----

  orgChart(series: string): OrgChart {
    return org.orgChart(this.db, series)
  }
  addAffiliation(series: string, name: string, parentId: number | null): number {
    return org.addAffiliation(this.db, this.log, series, name, parentId)
  }
  renameAffiliation(id: number, name: string): void {
    org.renameAffiliation(this.db, this.log, id, name)
  }
  deleteAffiliation(id: number): void {
    org.deleteAffiliation(this.db, this.log, id)
  }
  moveAffiliation(id: number, parentId: number | null, index?: number): void {
    org.moveAffiliation(this.db, this.log, id, parentId, index)
  }
  placeCharacters(ids: number[], affiliationId: number | null): void {
    org.placeCharacters(this.db, this.log, ids, affiliationId)
  }
  setWiki(series: string, w: string | null): void {
    org.setWiki(this.db, this.log, series, w)
  }
  applyAffiliations(series: string, items: { characterId: number; path: string[] }[]): number {
    return org.applyPaths(this.db, this.log, series, items)
  }

  // Ask the game's wiki (by character name) for affiliations. `ids` = which
  // characters (default: the ones without an affiliation). Finds the wiki
  // first when the game has none set.
  wikiLookup(series: string, ids?: number[]): { id: number; done: Promise<WikiLookupResult> } {
    return this.queue.add('위키에서 소속 찾기', async (ctx) => {
      if (!this.settings().allowWebLookup) throw new Error('설정에서 "외부 조회"를 허용해야 위키를 찾을 수 있습니다')
      const get = this.opts.wikiGet ?? wiki.fetchJson
      const chart = org.orgChart(this.db, series)
      let w = chart.wiki
      if (!w) {
        // by the system name (the English wiki's spelling)
        w = await wiki.findWiki(chart.seriesSystemName, get, ctx.signal)
        if (!w) throw new Error(`"${series}" 위키를 찾지 못했습니다. 조직도에서 위키 주소를 직접 넣어 주세요`)
        this.db.prepare('UPDATE series SET wiki = ? WHERE id = ?').run(w, org.seriesIdOf(this.db, series))
      }
      const chars = chart.characters.filter((c) => (ids ? ids.includes(c.id) : c.affiliationId === null))
      const shownName = new Map(chars.map((c) => [c.id, c.name]))
      const found = await wiki.lookupAll(w, chars.map((c) => ({ id: c.id, name: c.systemName })), ctx, get, this.opts.wikiGapMs)
      const suggestions = found.map((s) => ({ ...s, name: shownName.get(s.characterId) ?? s.name }))
      return { wiki: w, suggestions }
    })
  }

  // 조직도 불러오기 — read a tree (wiki page / picture), preview what it
  // would change; orgImportApply applies it (one undo step).
  orgImportLink(series: string, url: string): { id: number; done: Promise<OrgImportPreview> } {
    return this.queue.add('조직도 불러오기', async (ctx) => {
      ctx.step?.('위키 문서 읽는 중')
      const page = await orgImport.fetchWikiPage(url, this.opts.wikiGet ?? wiki.fetchJson, ctx.signal)
      const tree = orgImport.parseOrgWikitext(page.text)
      if (!tree.length) throw new Error(`"${page.title}" 문서에서 소속 목록을 찾지 못했습니다 (제목 아래 목록 형태의 문서만 읽습니다)`)
      return org.importTree(this.db, this.log, series, page.title, tree, false)
    })
  }
  orgImportImage(series: string, data: Buffer, name: string, translate: boolean): { id: number; done: Promise<OrgImportPreview> } {
    return this.queue.add('조직도 불러오기', async (ctx) => {
      ctx.step?.('LLM이 그림을 읽는 중')
      const chart = org.orgChart(this.db, series)
      const known = {
        affiliations: chart.nodes.flatMap((n) => [n.name, n.systemName, ...n.aliases]),
        characters: chart.characters.flatMap((c) => (c.name === c.systemName ? [c.name] : [c.name, c.systemName]))
      }
      const tree = await orgImport.treeFromImage(this.settings(), series, data, known, translate, ctx.signal)
      if (!tree.length) throw new Error('그림에서 소속을 찾지 못했습니다')
      return org.importTree(this.db, this.log, series, name, tree, false, translate)
    })
  }
  orgImportApply(series: string, source: string, tree: OrgImportNode[], translate = false): OrgImportPreview {
    return org.importTree(this.db, this.log, series, source, tree, true, translate)
  }

  // 한글 이름: proposals from the game's data site / a roster picture / the
  // LLM by name; applyNames sets the shown names.
  gameDataSite(series: string): string | null {
    return koNames.gameDataSite(series) ?? koNames.gameDataSite(this.systemSeriesName(series))
  }
  private systemSeriesName(series: string): string {
    const id = seriesIdByName(this.db, series)
    return id === undefined ? series : (this.db.prepare('SELECT name FROM series WHERE id = ?').get(id) as { name: string }).name
  }
  namesFromGameData(series: string): { id: number; done: Promise<NamePlan> } {
    return this.queue.add('한글 이름 찾기', async (ctx) => {
      ctx.step?.(`${this.gameDataSite(series) ?? '게임 데이터'} 읽는 중`)
      return koNames.planFromGameData(this.db, series, this.opts.wikiGet ?? wiki.fetchJson, ctx.signal)
    })
  }
  namesFromRoster(series: string, data: Buffer, name: string): { id: number; done: Promise<NamePlan> } {
    return this.queue.add('한글 이름 찾기', async (ctx) => {
      ctx.step?.('LLM이 명부를 읽는 중')
      return koNames.planFromRoster(this.db, this.settings(), series, data, name, ctx.signal)
    })
  }
  namesForTitles(): { id: number; done: Promise<NamePlan> } {
    return this.queue.add('게임 이름 번역', async (ctx) => {
      ctx.step?.('LLM이 번역하는 중')
      return koNames.planSeriesTitles(this.db, this.settings(), ctx.signal)
    })
  }
  namesForSmallGames(maxChars: number): { id: number; done: Promise<NamePlan> } {
    return this.queue.add('캐릭터 적은 게임 번역', async (ctx) => {
      ctx.step?.('LLM이 번역하는 중')
      return koNames.planSmallGames(this.db, this.settings(), maxChars, ctx.signal)
    })
  }
  applyNames(changes: NameChange[], source: string): number {
    return koNames.applyNames(this.db, this.log, changes, `한글 이름 (${source})`)
  }

  unknownClusters(): ClusterResult {
    return unknownClusters(this.db, this.settings().thresholds.clusterSimilarity)
  }

  // ---- library ----

  // `ratings`: the library's rating filter → each count also shown filtered.
  tree(ratings?: RatingPick[], groups?: number[], folders?: string[]): LibraryTree {
    const s = this.settings()
    return libraryTree(this.db, ratings, this.dupCount(), groups, s.ignoredCharacterTags, libraryFolders(s), folders)
  }

  // ---- 공유 파일 (.sortapack) ----

  async exportPack(file: string, appVersion: string, o: PackExportOptions): Promise<number> {
    const buf = await pack.exportPack(this.db, appVersion, o)
    await fsp.writeFile(file, buf)
    return buf.length
  }
  // What importing `file` would do (nothing is changed).
  async previewPack(file: string, o: { overwrite: boolean; learned: boolean }): Promise<PackPreview> {
    return pack.planImport(this.db, await pack.readPack(await fsp.readFile(file)), o).preview
  }
  async importPack(file: string, o: { overwrite: boolean; learned: boolean }): Promise<PackPreview> {
    return pack.importPack(this.db, this.log, await pack.readPack(await fsp.readFile(file)), o)
  }

  // ---- 분류 정보 파일 (<정리 폴더>/.sorta/library.sortapack, libfile.ts) ----

  // A file with pictures → register them (relative to my organize folder) as
  // they were classified there. One undo step.
  runRestore(file: string, o: { learned: boolean; overwrite?: boolean }, label = '분류 정보 불러오기'): { id: number; done: Promise<RestoreResult> } {
    return this.queue.add(label, async (ctx) => {
      const root = this.settings().organizeDir
      if (!root) throw new Error('설정에서 정리 폴더를 먼저 정하세요 (그림은 정리 폴더 기준으로 찾습니다)')
      const p = await pack.readPack(await fsp.readFile(file))
      const r = await libfile.restoreFiles(this.db, this.log, p, root, this.paths.thumbsDir, { ...o, label }, ctx)
      if (file === libfile.libFilePath(root)) this.stampLibFile(root, p.createdAt)
      return r
    })
  }

  // The organize folder's file, when it was written somewhere else (another
  // PC, a reinstall) after this library last wrote or read it.
  async pendingLibFile(): Promise<string | null> {
    const root = this.settings().organizeDir
    if (!root) return null
    const file = libfile.libFilePath(root)
    if (!existsSync(file)) return null
    try {
      const p = await pack.readPack(await fsp.readFile(file))
      if (!p.files?.length) return null
      return p.createdAt > (this.settings().libraryFileStamps[root] ?? 0) ? file : null
    } catch {
      return null // unreadable / from a newer Sorta: leave it alone
    }
  }

  private stampLibFile(root: string, at: number): void {
    this.saveSettings({ libraryFileStamps: { ...this.settings().libraryFileStamps, [root]: at } })
    this.libMark = this.changeMark()
  }

  // Rows changed by this connection so far — the library file is rewritten
  // only when this moved since the last write.
  changeMark(): number {
    return (this.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n
  }
  private libMark = -1
  libFileDirty(): boolean {
    const s = this.settings()
    return !!s.organizeDir && s.libraryFile && this.changeMark() !== this.libMark
  }

  private libPack(appVersion: string): pack.Pack {
    const s = this.settings()
    return pack.buildPack(this.db, appVersion, {
      includeLearned: s.libraryFileLearned,
      includeUserRefs: s.libraryFileLearned,
      filesRoot: s.organizeDir,
      filesRoots: s.sourceDirs
    })
  }

  async writeLibFile(appVersion: string): Promise<boolean> {
    const s = this.settings()
    if (!s.organizeDir || !s.libraryFile || !existsSync(s.organizeDir)) return false
    const p = this.libPack(appVersion)
    await libfile.writeLibFile(s.organizeDir, p)
    this.stampLibFile(s.organizeDir, p.createdAt)
    if (s.libraryFileThumbs) {
      const shas = new Set((p.files ?? []).map((f) => f.sha))
      const rows = (this.db.prepare('SELECT sha256 AS sha, thumbnail_path AS path FROM images').all() as { sha: string; path: string | null }[]).filter(
        (r) => shas.has(r.sha)
      )
      await libfile.syncThumbs(s.organizeDir, rows)
    }
    return true
  }

  // On quit (no await possible).
  writeLibFileSync(appVersion: string): void {
    if (!this.libFileDirty()) return
    const s = this.settings()
    if (!existsSync(s.organizeDir)) return
    const p = this.libPack(appVersion)
    libfile.writeLibFileSync(s.organizeDir, p)
    this.stampLibFile(s.organizeDir, p.createdAt)
  }

  // ---- 모바일 변경 파일 (<정리 폴더>/.sorta/mobile, mobile.ts) ----

  async pendingMobileEdits(): Promise<string[]> {
    const root = this.settings().organizeDir
    return root ? mobile.pendingMobileFiles(root) : []
  }
  runMobileEdits(files: string[], trash?: TrashFn): { id: number; done: Promise<MobileResult> } {
    return this.queue.add('모바일 변경 반영', () =>
      mobile.applyMobileFiles(
        this.db,
        this.log,
        files,
        trash ? { fn: trashFor(this.settings().organizeDir, trash, true), thumbsDir: this.paths.thumbsDir } : undefined
      )
    )
  }

  // ---- 중복 정리 ----

  // Near-duplicate groups; cached until images / set-aside / 중복 아님 /
  // thresholds change. The first check reads thumbnails (a few seconds).
  private dupCache: { key: string; groups: DupGroup[] } | null = null
  private dupRun: { key: string; p: Promise<DupGroup[]> } | null = null
  private dupKey(): string {
    const k = this.db
      .prepare(
        `SELECT (SELECT COUNT(*) FROM images) || ':' || (SELECT COALESCE(MAX(id), 0) FROM images) || ':' ||
                (SELECT COUNT(*) FROM images WHERE set_aside = 1) || ':' || (SELECT COUNT(*) FROM not_dup) || ':' ||
                (SELECT COALESCE(SUM(id), 0) FROM images WHERE phash IS NOT NULL) AS k`
      )
      .get() as { k: string }
    const t = this.settings().thresholds
    return `${k.k}:${t.dupDistance}:${t.dupDetail}`
  }
  async duplicates(): Promise<DupGroup[]> {
    const key = this.dupKey()
    if (this.dupCache?.key === key) return this.dupCache.groups
    if (this.dupRun?.key !== key) {
      const t = this.settings().thresholds
      const p = this.queue
        .add('중복 확인', () => dupes.duplicateGroups(this.db, t.dupDistance, t.dupDetail, this.opts.grayLoader))
        .done.then((groups) => ((this.dupCache = { key, groups }), groups))
      this.dupRun = { key, p }
    }
    return this.dupRun.p
  }
  // Images in duplicate groups, when known (the tree shows it).
  private dupCount(): number | null {
    return this.dupCache && this.dupCache.key === this.dupKey() ? this.dupCache.groups.reduce((n, g) => n + g.images.length, 0) : null
  }
  // Move duplicates to <정리 폴더>/중복 (hidden from the library). One undo step.
  // 삭제 → the OS recycle bin (`trash` from the host), out of the library.
  runTrash(ids: number[], trash: TrashFn): { id: number; done: Promise<{ trashed: number; failed: string[] }> } {
    const fn = trashFor(this.settings().organizeDir, trash)
    return this.queue.add('삭제', () => trashImages(this.db, ids, fn, this.paths.thumbsDir))
  }

  // 라이브러리 갱신 (after an import): pictures whose file is gone leave the
  // library; files moved inside the organize folder are followed first.
  runPruneMissing(): { id: number; done: Promise<RefreshResult> } {
    return this.queue.add('라이브러리 갱신', (ctx) => {
      const s = this.settings()
      return pruneMissing(this.db, { roots: [...s.sourceDirs, s.organizeDir], organizeDir: s.organizeDir, thumbsDir: this.paths.thumbsDir }, ctx)
    })
  }

  // Pictures in a source folder that removing it takes out of the library.
  sourceImages(dir: string): number[] {
    const s = this.settings()
    return sourceImageIds(this.db, dir, [s.organizeDir, ...s.sourceDirs.filter((d) => d !== dir)])
  }
  // Library rows only — the files stay where they are.
  runRemoveSource(dir: string): { id: number; done: Promise<{ trashed: number; failed: string[] }> } {
    return this.queue.add('원본 폴더 제거', () => trashImages(this.db, this.sourceImages(dir), async () => {}, this.paths.thumbsDir))
  }

  runSetAside(ids: number[]): { id: number; done: Promise<{ moved: number; failed: string[] }> } {
    return this.queue.add('중복 따로 두기', () => dupes.setAside(this.db, this.log, ids, this.settings().organizeDir))
  }
  notDuplicate(ids: number[]): void {
    dupes.markNotDuplicate(this.db, this.log, ids)
  }

  // File size / modified time of images that lack them (sorting by 크기 / 날짜).
  runFileStats(): { id: number; done: Promise<number> } {
    return this.queue.add('파일 정보 확인', () => fillFileStats(this.db))
  }

  // Camie's stored noise scores (see trimCamie) dropped once per data folder.
  runTrimCamie(): { id: number; done: Promise<number> } | null {
    if (this.db.prepare("SELECT 1 FROM settings WHERE key = 'camieTrimmed'").get()) return null
    return this.queue.add('태그 점수 정리', async (ctx) => {
      const n = await trimStoredCamie(this.db, ctx)
      if (!ctx.signal.aborted) this.db.prepare("INSERT OR REPLACE INTO settings (key, value_json) VALUES ('camieTrimmed', 'true')").run()
      return n
    })
  }

  // ---- 즐겨찾기 · 평점 · 그룹 (each change is one undo step) ----

  setFavorite(ids: number[], on: boolean): void {
    collect.setFavorite(this.db, this.log, ids, on)
  }
  setStars(ids: number[], stars: number): void {
    collect.setStars(this.db, this.log, ids, stars)
  }
  groups(): { id: number; name: string }[] {
    return collect.listGroups(this.db)
  }
  createGroup(name: string, ids?: number[]): number {
    return collect.createGroup(this.db, this.log, name, ids)
  }
  renameGroup(id: number, name: string): void {
    collect.renameGroup(this.db, this.log, id, name)
  }
  deleteGroup(id: number): void {
    collect.deleteGroup(this.db, this.log, id)
  }
  setGroupMembership(ids: number[], groupId: number, on: boolean): void {
    collect.setGroupMembership(this.db, this.log, ids, groupId, on)
  }

  images(f: LibraryFilter, dupIds: number[] = []): ImageItem[] {
    return listImages(this.db, f, dupIds, libraryFolders(this.settings()))
  }
  // The library grid: the 중복 의심 node waits for the duplicate check.
  async libraryImages(f: LibraryFilter): Promise<ImageItem[]> {
    const dupIds = f.node.type === 'dups' ? (await this.duplicates()).flatMap((g) => g.images.map((i) => i.id)) : []
    return this.images(f, dupIds)
  }

  close(): void {
    void stopTunnel()
    this.db.close()
  }
}

export { DEFAULT_SETTINGS } from './settings'
export { JobQueue, CancelledError } from './queue'
export { ActionLog } from './actionLog'
export type * from './ml/types'
