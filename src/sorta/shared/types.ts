// Types shared by core, main and renderer. Plain data only (crosses IPC).

export type Rating = 'general' | 'sensitive' | 'r18' | 'unknown'
export type MatchStatus = 'auto' | 'confirmed' | 'pending' | 'unknown'
export type ImageKind = 'character' | 'original' | 'other' | 'unknown' | 'group' // group: 단체 사진으로만 분류 (shown; stored as group_only)
export type SafeMode = 'show' | 'blur' | 'hide'
export type AssistMode = 'none' | 'pixai' | 'pixai+camie'
export type ModelId = 'wd' | 'pixai' | 'camie' | 'series' | 'ccip'

// Tunable numbers (CLAUDE.md §5, §6, §9: never hard-coded in the pipeline).
export interface Thresholds {
  autoAccept: number // a character tag ≥ this → in the picture, auto-confirmed
  reviewMin: number // candidates below this are flagged "low confidence"
  candidateMin: number // any candidate ≥ this → review queue; else unknown
  r18Threshold: number // questionable + explicit ≥ this → R-18
  sensitiveThreshold: number // sensitive ≥ this → 민감
  ratingMargin: number // ± band around rating thresholds → review
  groupThreshold: number // this many characters (same game, mixed) → 단체
  assistAccept: number // PixAI alone ≥ this → auto-confirm
  agreeMin: number // two models both ≥ this on the same character → auto-confirm
  camieSoloMin: number // a character only Camie names needs ≥ this to even reach review
  knnCandidate: number // learned-character similarity ≥ this → candidate (CCIP same-character ≈ 0.64)
  knnAccept: number // learned-character similarity ≥ this (and clear of the runner-up) → auto-confirm
  knnMargin: number // best learned character must beat the second by this much to auto-confirm
  clusterSimilarity: number // unknown images this alike form a group (미확인 묶음)
  dupDistance: number // pHash bits that may differ for two pictures to count as duplicates
  dupDetail: number // and no 8×8 area may differ more than this (0–255): keeps 차분 (variants) apart
}

export interface Settings {
  sourceDirs: string[] // folders scanned for images
  watch: boolean // auto-import new files in sourceDirs
  organizeDir: string // root the sorted originals are moved into ('' = not set)
  // 분류 정보 파일: keep <organizeDir>/.sorta/library.sortapack up to date
  // (games, 소속, characters, every organized picture's 분류 결과) so another
  // install reads the folder back already classified (core/libfile.ts).
  libraryFile: boolean
  libraryFileLearned: boolean // with 학습 데이터 (learned + my confirmed pictures' vectors)
  libraryFileThumbs: boolean // 미리 보기 too (<organizeDir>/.sorta/thumbs, for the mobile app)
  libraryFileStamps: Record<string, number> // organize folder → createdAt of the file last written / read
  moveAuto: boolean // also move auto-confirmed images (else only user-confirmed)
  splitByRating: boolean // 일반/ · 민감/ · R-18/ top folders
  safeR18: SafeMode
  safeSensitive: SafeMode
  thresholds: Thresholds
  // Character tags never treated as characters (player avatar, mascots …).
  ignoredCharacterTags: string[]
  // Second opinion on images the main tagger couldn't settle (Camie never decides alone).
  assistMode: AssistMode
  learnPerCharacter: number // Safebooru pictures fetched per learned character
  learnMinPosts: number // skip characters with fewer pictures than this
  booruSource: 'danbooru' | 'gelbooru' | 'safebooru' // where reference pictures come from
  learnSensitive: boolean // Danbooru / Gelbooru: also use rating:sensitive pictures (swimsuits etc.)
  // Gelbooru's API needs an account's key (계정 설정 › API Access Credentials).
  // Without one Gelbooru is skipped. Kept in sorta.db only, never in the library files.
  gelbooruUserId: string
  gelbooruApiKey: string
  useGpu: boolean
  allowWebLookup: boolean // wiki / LLM lookups by character name (opt-in)
  // LLM for reading an org chart picture (조직도 불러오기 › 이미지): Gemini or
  // any OpenAI-compatible vision API. One key per provider, kept in sorta.db only.
  llmProvider: LlmProvider
  llmKeys: Partial<Record<LlmProvider, string>>
  llmModel: string
  llmBaseUrl: string // OpenAI-compatible endpoint (filled from the preset; edited for ollama / custom)
  allowImageSearch: boolean // 구글 렌즈: the one place a picture leaves the PC, only on the user's click (opt-in)
  autoUpdate: boolean
  theme: 'light' | 'dark'
  wheelNavigate: boolean // 크게 보기: mouse wheel → previous / next image
  // Library view (kept between sessions)
  libRatings: RatingPick[] // 분류 filter
  libRatingsPrev: RatingPick[] | null // selection before "전체" was ticked
  libGroups: number[] // 그룹 filter (checked groups; empty = all pictures)
  libFolders: string[] // 폴더 분류 (hidden library folders; '' = 그 밖)
  libFavOnly: boolean // 즐겨찾기만
  libSort: SortKey
  libDir: SortDir
  libLayout: 'grid' | 'list'
  treeSort: 'name' | 'count' // left tree: games / characters by name or image count
  thumbSize: 's' | 'm' | 'l'
}

export interface ProgressEvent {
  jobId: number
  name?: string // the job as queued (label can change while it runs)
  label: string
  done: number
  total: number // 0 = indeterminate
  unit?: 'bytes' // done/total are bytes (shown as MB)
  // The current step inside done/total (e.g. 그림 받기 12 / 30 for one character)
  detail?: string
  step?: { done: number; total: number }
  state: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  error?: string
  background?: boolean // never blocks other actions; yields to any other job
}

export interface AppInfo {
  version: string
  embedded: boolean // running inside Halftone (no own updater / window chrome)
  dataDir: string
  dbPath: string
  schemaVersion: number
}

// ---- library (renderer views) ----

export type LibraryNode =
  | { type: 'all' }
  | { type: 'favorite' }
  | { type: 'group'; id: number }
  | { type: 'affiliation'; id: number } // its characters' pictures (group shots included), sub-affiliations too
  | { type: 'dups' } // near-duplicate groups (중복 정리 view)
  | { type: 'setAside' } // duplicates the user set aside
  | { type: 'series'; id: number }
  | { type: 'character'; id: number }
  | { type: 'pending' } // has a character awaiting review
  | { type: 'ratingReview' } // rating fell in a borderline band
  | { type: 'unknown' } // classified, no character found
  | { type: 'original' } // marked "오리지널" (original character)
  | { type: 'other' } // marked "기타" (scenery, no people)
  | { type: 'groupShot'; id?: number } // 단체 사진으로만 분류 (id: of one game)
  | { type: 'unclassified' } // imported, tagger not run yet

export type RatingPick = Exclude<Rating, 'unknown'>
export type SortKey = 'name' | 'date' | 'type' | 'size' | 'stars' | 'random'
export type SortDir = 'asc' | 'desc'

export interface LibraryFilter {
  node: LibraryNode
  ratings: RatingPick[] // all three = no rating filter (unrated images included)
  groups?: number[] // only pictures in one of these groups (empty / absent = no group filter)
  folders?: string[] // 폴더 분류: hidden library folders ('' = 그 밖의 폴더)
  favOnly?: boolean // 즐겨찾기만 (within the node)
  q: string
  sort: SortKey
  dir: SortDir
  seed?: number // random order: the same seed keeps the same order (재정렬 = new seed)
}

export interface TreeCharacter {
  id: number
  name: string
  count: number // base character: its images incl. outfit versions
  shown?: number // with the rating filter (only when it filters something)
  tag?: string | null // danbooru tag (무시 목록 works on tags)
  children?: TreeCharacter[] // outfit / version characters (e.g. Ako (Dress))
}
// 소속 in the library tree: sub-affiliations, then its characters.
export interface TreeAffiliation {
  id: number
  name: string
  count: number // pictures with any character of it (or of a sub-affiliation)
  shown?: number
  children: TreeAffiliation[]
  characters: TreeCharacter[]
}
export interface TreeSeries {
  id: number
  name: string
  count: number
  shown?: number
  affiliations: TreeAffiliation[] // top-level 소속 (조직도 order)
  characters: TreeCharacter[] // characters without a 소속
  groupShots?: number // 단체 사진 of this game
  groupShotsShown?: number
}
export type TreeCounts = {
  all: number
  favorite: number
  pending: number
  ratingReview: number
  unknown: number
  original: number
  other: number
  groupShot: number
  unclassified: number
  setAside: number
}
export interface LibraryTree {
  series: TreeSeries[]
  groups: { id: number; name: string; count: number; shown?: number }[]
  counts: TreeCounts
  shown?: TreeCounts // the same with the rating filter (absent when nothing is filtered)
  dups: number | null // images in near-duplicate groups (null = not checked yet)
  ignored: { tag: string; name: string; series: string | null }[] // 무시한 캐릭터 (the settings list, named when known)
  folders?: { path: string; count: number }[] // 폴더 분류: library folders ('' = 그 밖) and their pictures
}

export interface DupGroup {
  key: string // member ids
  images: {
    id: number
    path: string
    name: string
    thumb: string | null
    width: number | null
    height: number | null
    size: number | null
    rating: Rating
    characters: string[]
    similarity: number // 닮음 % to the first (best) one
    near: boolean // a copy of the first one itself (not only through another member)
  }[] // best first (suggested to keep)
}

export interface ImageItem {
  id: number
  path: string
  thumb: string | null
  width: number | null
  height: number | null
  rating: Rating
  ratingReview: boolean
  kind: ImageKind
  groupSeries?: string | null // 단체 사진: its game
  dupOf: number | null
  error: string | null
  name: string // file name
  fileSize: number | null
  mtime: number | null // file modified (ms)
  importedAt: number
  favorite: boolean
  stars: number // 0–5
  groups: number[] // fav_groups ids
  // One per detected character: name (null = unknown) and status.
  characters: { id: number | null; name: string | null; series: string | null; tag: string | null; status: MatchStatus; confidence: number | null }[]
}

export interface ModelInfo {
  id: ModelId
  license: string
  note?: string
  label: string
  installed: boolean
  bytes: number
  totalBytes: number
}

// ---- review (Phase 2) ----

export type ReviewKind = 'character' | 'rating'

export interface CharacterHit {
  id: number // 0 = not in the library yet: a character a tagger knows (see `tag`)
  name: string
  series: string
  n: number // images sorted under it
  tag?: string // model-known character: created via characterFromTag when picked
}

export interface ReviewCandidate {
  id: number
  name: string
  series: string
  score: number
  low: boolean // below reviewMin → "낮은 확신"
  refs: string[] // thumbnails of images already sorted under it (max 4)
  // Same character in another outfit as an already-confirmed one → the user
  // chooses "replace" (it's that outfit) or "both" (two outfits in the picture).
  relatedTo?: { id: number; name: string }
}

export interface ReviewItem {
  id: number
  path: string
  thumb: string | null
  width: number | null
  height: number | null
  rating: Rating
  ratingScore: number | null
  confirmed: { id: number; name: string; series: string }[] // already in the picture (auto/confirmed)
  candidates: ReviewCandidate[]
}

export interface UndoResult {
  ok: boolean
  label: string | null // what was undone; null = nothing left
}

// ---- character learning (Phase 3) ----

export interface LearnedCharacter {
  characterId: number
  name: string
  series: string
  tag: string
  refs: number // Safebooru reference pictures
  userRefs: number // user-confirmed reference crops
  learnedAt: number
}

export interface LearnPlanInfo {
  seriesTag: string
  source?: string // which site the counts come from
  learn: { name: string; post_count: number }[]
  known: number
  learned: number
  tooFew: number
  knownTags: string[] // a tagger already knows them
  learnedTags: string[] // learned before
  tooFewTags: { name: string; post_count: number }[] // too few usable pictures
}

export interface GameOption {
  tag: string // danbooru copyright tag, e.g. blue_archive
  name: string
}

// ---- organizing (Phase 4) ----

export interface OrganizeMove {
  id: number
  from: string
  to: string
}

export interface OrganizePlan {
  moves: OrganizeMove[]
  unsettled: number // still in review / unknown → stays put
  already: number // already in the right folder
  byFolder: { folder: string; n: number }[] // relative to the organize folder
}

export interface ManagedCharacter {
  id: number
  name: string // shown (표시 이름, else the system name)
  systemName: string // tag matching, wiki / LLM lookups
  aliases: string[]
  tag: string | null
  parentId: number | null // outfit version of
  seriesId: number
  series: string // shown
  seriesSystemName: string
  affiliation: string | null
  images: number
  refs: number // learning references
}

export interface UnknownCluster {
  key: string // member image ids (stable while the group is unchanged)
  images: { id: number; path: string; thumb: string | null; rating: Rating }[]
  similarity: number // weakest member's best link
}

export interface ClusterResult {
  clusters: UnknownCluster[]
  loose: number // unknown images that look like no other
  notEmbedded: number // not compared yet (learning model missing / pending)
}

// 소속 조직도 (Phase 4): nested affiliations of one game.
export interface OrgNode {
  id: number
  name: string // shown
  systemName: string
  aliases: string[] // earlier names (wiki answers in the old spelling still match)
  parentId: number | null
  order: number
}
export interface OrgCharacter {
  id: number
  name: string // shown
  systemName: string
  affiliationId: number | null
  images: number
}
export type LlmProvider = 'gemini' | 'groq' | 'openrouter' | 'mistral' | 'ollama' | 'custom'
// Provider defaults (same as Halftone's), filled in when a provider is picked.
export const LLM_PRESETS: Record<LlmProvider, { llmBaseUrl: string; llmModel: string } | null> = {
  gemini: { llmBaseUrl: '', llmModel: 'gemini-2.5-flash' },
  groq: { llmBaseUrl: 'https://api.groq.com/openai/v1', llmModel: 'qwen/qwen3.8-27b' },
  openrouter: { llmBaseUrl: 'https://openrouter.ai/api/v1', llmModel: 'google/gemma-4-31b-it:free' },
  mistral: { llmBaseUrl: 'https://api.mistral.ai/v1', llmModel: 'mistral-large-latest' },
  ollama: { llmBaseUrl: 'http://localhost:11434/v1', llmModel: 'gemma3:12b' },
  custom: null
}

// 조직도 불러오기: a tree read from a wiki page (link) or a picture (LLM).
export interface OrgImportNode {
  name: string
  aliases: string[] // other names of the same group (A/B on a wiki page)
  match?: string // the existing affiliation it is (picture read with 한글 번역: name = the Korean one)
  characters: { name: string; match?: string }[] // characters in it (pictures only)
  children: OrgImportNode[]
}
// What applying it would do, one row per node (tree order).
export interface OrgImportRow {
  depth: number
  name: string
  status: 'new' | 'moved' | 'same'
  from?: string // moved: where it was (parent name, or 최상위)
  renamed?: string // 한글 번역: its name before
  aliases: string[] // names added as aliases
  characters: { name: string; found: boolean; renamed?: string }[]
}
export interface OrgImportPreview {
  source: string // page title / file name
  tree: OrgImportNode[]
  rows: OrgImportRow[]
  created: number
  moved: number
  placed: number // characters placed
  renamed: number // names changed to the picture's (한글 번역)
  unknown: string[] // character names with no match in the game
  translate: boolean // picture read with 소속 및 학생 이름 한글로 번역
}

// 한글 이름: renames proposed from a game's data site or a roster picture.
export interface NameChange {
  kind: 'character' | 'affiliation' | 'series'
  id: number
  from: string
  to: string
  series?: string // its game, when a plan spans several
}
export interface NamePlan {
  source: string
  changes: NameChange[]
  unmatched: number // names of mine the source had nothing for
}

export interface OrgChart {
  series: string // shown
  seriesSystemName: string
  wiki: string | null // Fandom domain, e.g. bluearchive.fandom.com
  nodes: OrgNode[]
  characters: OrgCharacter[] // base characters (outfit versions follow them)
}

// Affiliation found on the game's wiki for one character — shown for the
// user to accept, never applied on its own.
export interface WikiSuggestion {
  characterId: number
  name: string
  page: string | null // wiki page title
  url: string | null
  path: string[] // suggested nesting, top first (e.g. Liyue › Wangsheng Funeral Parlor)
  fields: { field: string; value: string }[] // everything affiliation-like on the page
  error?: string
}
export interface WikiLookupResult {
  wiki: string
  suggestions: WikiSuggestion[]
}

// 공유 파일 (.sortapack)
export interface PackExportOptions {
  seriesIds?: number[] // games to include (default: all)
  includeLearned: boolean // learned reference vectors
  includeUserRefs: boolean // vectors from my own confirmed pictures (off by default)
  // Also every picture under this folder (the organize folder) with its 분류 결과;
  // then all games go in and my own vectors travel per picture.
  filesRoot?: string
  filesRoots?: string[] // and the pictures under these folders (the source folders), placed by `roots`
}
export interface PackPreview {
  games: number
  newGames: number
  newAffiliations: number
  newCharacters: number
  learnedCharacters: number
  refs: number
  userRefs: number // references in the file that came from the sender's own pictures
  conflicts: string[] // "Hina: 내 소속 Gehenna · 파일 Prefect Team"
  modelMismatch: boolean // learned data made with another model → skipped
  app: string
  createdAt: number
  files: number // pictures with their 분류 결과 in the file (0 = games / characters only)
}
