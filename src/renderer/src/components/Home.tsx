import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { JSX } from 'react'
import { useStore, useSeriesRoots } from '../store'
import { libraryFolders, workFolder, selectWorks, SORT_LABELS, groupSeries, matchesSearch, tagTokens, tokenLabel, analyzeSeries, CHAP_FAV_PREFIX, FAV_BASE, titleKey, type SeriesGroup, isComicCode, sortSeries } from '../util'
import type { SortMode, Work } from '../../../shared/types'
import type { Filter } from '../store'
import { langCategory, LANG_CAT_LABELS, type LangCat } from '../../../shared/lang'
import Caret from './Caret'
import { SearchIcon, SyncIcon, GridIcon, MenuIcon, FavoriteIcon, AddIcon, CloseIcon, StarIcon, SettingsIcon } from './icons'
import Dropdown from './Dropdown'
import WorkCard from './WorkCard'
import WorkGridCard from './WorkGridCard'
import SeriesCard from './SeriesCard'
import SeriesGridCard from './SeriesGridCard'
import OnlineFavCard from './OnlineFavCard'
import FavDlToggle, { FavSortSelect } from './FavDlToggle'
import TagSearchInput from './TagSearchInput'
import FloatSearch from './FloatSearch'
import Pager from './Pager'
import ConfirmModal from './ConfirmModal'
import SelectBar from './SelectBar'
import { mergeFavorites, type FavEntry } from '../favorites'
import { useFavSummaries, getFavLanguage, loadFavLanguages } from '../favSummaries'
import GroupName from './GroupName'
import { useLock } from '../lock'

// 언어 분류 rows. 자체 번역 (self) = a copy saved by 번역 편집기 › 사본으로 저장,
// named "<title> (번역)" (" (n)" when the name was taken): its own row.
// 미분류 (none) = works with no language tag.
type LangKey = LangCat | 'self' | 'none'
const LANG_CATS: LangKey[] = ['korean', 'self', 'english', 'japanese', 'other', 'none']
const LANG_LABELS: Record<LangKey, string> = { ...LANG_CAT_LABELS, self: `${LANG_CAT_LABELS.korean} (자체)`, none: '미분류' }
const SELF_TRANS = /\(번역\)(?: \(\d+\))?$/
// The folder name, or the title (a merged work's folder is its parent).
const selfTrans = (w: Work): boolean => SELF_TRANS.test(w.title) || (!w.sources && SELF_TRANS.test(w.path.split(/[\\/]/).pop() ?? ''))

export default function Home(): JSX.Element {
  const works = useStore((s) => s.works)
  const libraryMode = useStore((s) => s.libraryMode)
  const settings = useStore((s) => s.settings)
  const search = useStore((s) => s.search)
  const sort = useStore((s) => s.sort)
  const sortDir = useStore((s) => s.sortDir)
  const toggleSortDir = useStore((s) => s.toggleSortDir)
  const filter = useStore((s) => s.filter)
  const seed = useStore((s) => s.randomSeed)
  const loading = useStore((s) => s.loading)
  const setSearch = useStore((s) => s.setSearch)
  const setSort = useStore((s) => s.setSort)
  const setFilter = useStore((s) => s.setFilter)
  const reshuffle = useStore((s) => s.reshuffle)
  const homeLayout = useStore((s) => s.homeLayout)
  const setHomeLayout = useStore((s) => s.setHomeLayout)
  const onlineFavs = useStore((s) => s.onlineFavs)
  const favDownloadedOnly = useStore((s) => s.favDownloadedOnly)
  const setFavDownloadedOnly = useStore((s) => s.setFavDownloadedOnly)
  const popularRanks = useStore((s) => s.popularRanks)
  const setPopularRanks = useStore((s) => s.setPopularRanks)
  const showCoded = useStore((s) => s.showCoded)
  const showUncoded = useStore((s) => s.showUncoded)
  const setShowCoded = useStore((s) => s.setShowCoded)
  const setShowUncoded = useStore((s) => s.setShowUncoded)
  const langFilter = useStore((s) => s.langFilter)
  const setLangFilter = useStore((s) => s.setLangFilter)
  const groups = useStore((s) => s.settings.groups)
  const groupFilter = useStore((s) => s.groupFilter)
  const showUngrouped = useStore((s) => s.showUngrouped)
  const setGroupFilter = useStore((s) => s.setGroupFilter)
  const setShowUngrouped = useStore((s) => s.setShowUngrouped)
  const folderFilter = useStore((s) => s.folderFilter)
  const setFolderFilter = useStore((s) => s.setFolderFilter)
  const createGroup = useStore((s) => s.createGroup)
  const deleteGroup = useStore((s) => s.deleteGroup)
  const homeTopNonce = useStore((s) => s.homeTopNonce)
  const scrollRef = useRef<HTMLDivElement>(null)
  const searchRowRef = useRef<HTMLDivElement>(null)
  const mountNonce = useRef(homeTopNonce)
  const [delGroup, setDelGroup] = useState<{ id: string; name: string } | null>(null)

  // Restore the previous home scroll position on mount; save it continuously so
  // returning to the library lands where the user left off. 홈 pressed while
  // already home bumps homeTopNonce → jump to the top (but not on mount).
  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = useStore.getState().homeScroll
  }, [])
  useEffect(() => {
    if (homeTopNonce === mountNonce.current) return
    // Returning to the initial screen (홈 pressed while already home): clear the
    // search + tag/artist filter, but KEEP the chosen sort. Then first page/top.
    setQuery('')
    setSearch('')
    setFilter({ kind: 'all' })
    setPage(0)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [homeTopNonce])

  const [progress, setProgress] = useState<{ scanned: number; current: string } | null>(null)
  const [organizeProg, setOrganizeProg] = useState<{ moved: number; current: string } | null>(null)
  const [enrichProg, setEnrichProg] = useState<{ done: number; total: number } | null>(null)
  const [query, setQuery] = useState(search) // pending search text (applied on Enter/button)
  // Individual chips for the active search's tokens (comma-separated), shown above
  // the list. Removing a chip re-runs the search without it.
  const searchTokens = search.split(',').map((s) => s.trim()).filter(Boolean)
  const removeSearchToken = (tok: string): void => {
    const q = searchTokens.filter((t) => t !== tok).join(', ')
    setQuery(q)
    setSearch(q)
  }
  // A tag clicked on a work card is appended to the search box (not searched
  // immediately), like the online browse. Consumes the store seed on change.
  const searchSeed = useStore((s) => s.searchSeed)
  useEffect(() => {
    if (!searchSeed) return
    setQuery((cur) => {
      const toks = cur.split(',').map((s) => s.trim()).filter(Boolean)
      return toks.includes(searchSeed.tok) ? cur : [...toks, searchSeed.tok].join(', ') + ', '
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchSeed?.nonce])
  // Only one classification panel (작품/언어/그룹 분류) open at a time — opening
  // one collapses whichever was open.
  const [openPanel, setOpenPanel] = useState<'cat' | 'lang' | 'group' | 'folder' | 'fav' | null>(null)
  const togglePanel = (p: 'cat' | 'lang' | 'group' | 'folder' | 'fav'): void =>
    setOpenPanel((cur) => (cur === p ? null : p))
  // Favorite lists the user has UNchecked in the drawer (all checked by default).
  const [favUnchecked, setFavUnchecked] = useState<string[]>([])
  // Favorites-view sort (mirrors the online favorites): 평점 높은순 / 최근 추가순.
  // Lives in the store so it survives Home unmount/remount (opening a work).
  const favSort = useStore((s) => s.favSort)
  const setFavSort = useStore((s) => s.setFavSort)
  const [newGroup, setNewGroup] = useState('')
  const submitNewGroup = async (): Promise<void> => {
    if (!newGroup.trim()) return
    await createGroup(newGroup)
    setNewGroup('')
  }
  const [loadingPopular, setLoadingPopular] = useState(false)

  // Load site popularity ranks the first time the user sorts by 인기순.
  useEffect(() => {
    if (sort !== 'popular' || popularRanks) return
    const codes = works.filter((w) => w.code).map((w) => w.code!)
    if (!codes.length) return
    setLoadingPopular(true)
    window.api
      .doujinPopularRanks(codes)
      .then(setPopularRanks)
      .finally(() => setLoadingPopular(false))
  }, [sort, popularRanks, works])

  useEffect(() => {
    return window.api.onScanProgress((p) => {
      if (p.done) setProgress(null)
      else setProgress({ scanned: p.scanned, current: p.current })
    })
  }, [])

  useEffect(() => {
    return window.api.onOrganizeProgress((p) => {
      if (p.done) setOrganizeProg(null)
      else setOrganizeProg({ moved: p.moved, current: p.current })
    })
  }, [])

  useEffect(() => {
    return window.api.onDoujinProgress((p) => {
      if (p.phase === 'enriching') setEnrichProg({ done: p.done, total: p.total })
      else if (p.phase === 'done') setEnrichProg(null)
    })
  }, [])

  // Only the current library's works (doujin vs general manga).
  const modeWorks = useMemo(
    () => works.filter((w) => (w.library ?? 'doujin') === libraryMode),
    [works, libraryMode]
  )
  // Tag autocomplete for the search box (replaces the old tag-builder row).
  const libTokens = useMemo(() => tagTokens(modeWorks), [modeWorks])

  // Groups are scoped per library mode.
  const modeGroups = useMemo(
    () => groups.filter((g) => (g.mode ?? 'doujin') === libraryMode),
    [groups, libraryMode]
  )

  // Category filter: choose whether coded / uncoded works appear, and which
  // languages. Works with no language tag show only under 미분류 (part of
  // 전체); 자체 번역 copies go by their own row.
  const allLang = LANG_CATS.every((c) => langFilter[c] !== false)
  const langPass = (lang: string | null, self = false): boolean => {
    if (self) return langFilter.self !== false
    const lc = langCategory(lang)
    return lc === null ? langFilter.none !== false : langFilter[lc]
  }
  const allGroups = modeGroups.every((g) => groupFilter[g.id] !== false) && showUngrouped
  // 폴더 분류: the mode's library folders ('' = works under none of them).
  const folders = useMemo(() => libraryFolders(settings, libraryMode), [settings, libraryMode])
  const folderOf = useMemo(() => new Map(modeWorks.map((w) => [w.id, workFolder(w, folders)])), [modeWorks, folders])
  const folderCounts = useMemo(() => {
    const n: Record<string, number> = {}
    for (const f of folderOf.values()) n[f] = (n[f] ?? 0) + 1
    return n
  }, [folderOf])
  const folderRows = [...folders, ...(folderCounts[''] ? [''] : [])]
  const allFolders = folderRows.every((f) => folderFilter[f] !== false)
  const categoryWorks = useMemo(
    () =>
      modeWorks.filter((w) => {
        if (folderFilter[folderOf.get(w.id) ?? ''] === false) return false
        // Normal mode hides the coded/language chips → don't let their state filter.
        if (libraryMode !== 'normal') {
          if (!(w.code ? showCoded : showUncoded)) return false
          if (!langPass(w.language, selfTrans(w))) return false
        }
        const gids = w.groups ?? []
        if (gids.length === 0) return showUngrouped
        return gids.some((id) => groupFilter[id] !== false)
      }),
    [modeWorks, showCoded, showUncoded, langFilter, groupFilter, showUngrouped, folderFilter, folderOf, libraryMode]
  )

  const favActive = filter.kind === 'favorites' || filter.kind === 'favlists'
  // General-manga: online (manga-site) favorites by normalized title — a local series
  // with the same title is the same favorite (one unified list).
  const onlineNormalFavKeys = useMemo(
    () =>
      new Set(
        Object.values(onlineFavs)
          .filter((f) => f.favorite && isComicCode(f.code))
          .map((f) => titleKey(f.title))
          .filter(Boolean)
      ),
    [onlineFavs]
  )
  const list = useMemo(() => {
    // In the favorites view, the dedicated 평점/최근 sort overrides the main sort.
    const effSort = favActive ? (favSort === 'rank' ? 'rank' : 'recent') : sort
    let base = selectWorks(
      categoryWorks,
      search,
      filter,
      effSort,
      seed,
      settings.ignoreBracketTagsInSort,
      popularRanks ?? undefined
    )
    // Unified favorites: also include downloaded works that are ONLINE favorites
    // even if they were never hearted locally (so a fav is a fav everywhere).
    if (favActive && filter.kind === 'favorites') {
      const onlineCodes = new Set(
        Object.values(onlineFavs)
          .filter((f) => f.favorite && !isComicCode(f.code))
          .map((f) => f.code)
      )
      const have = new Set(base.map((w) => w.id))
      const extra = categoryWorks.filter((w) => w.code && onlineCodes.has(w.code) && !have.has(w.id))
      if (extra.length) base = [...base, ...extra]
    }
    if (favActive || sortDir !== 'asc') return base
    const r = [...base].reverse()
    // Keep artist-less works last regardless of direction.
    if (sort === 'artist') return [...r.filter((w) => w.artist?.trim()), ...r.filter((w) => !w.artist?.trim())]
    return r
  }, [categoryWorks, search, filter, favActive, favSort, sort, sortDir, seed, settings.ignoreBracketTagsInSort, popularRanks, onlineFavs])

  // Normal mode: collapse chapters into one entry per series.
  const normal = libraryMode === 'normal'
  const normalRoots = useSeriesRoots()
  // Whole-mode series count (ignores the fav filter) for the 전체 chip.
  const seriesTotal = useMemo(
    () => (normal ? groupSeries(modeWorks, normalRoots).length : 0),
    [normal, modeWorks, normalRoots]
  )
  const seriesList = useMemo(() => {
    if (!normal) return []
    let arr = groupSeries(categoryWorks, normalRoots)
    const q = search.trim()
    if (q) {
      const ql = q.toLowerCase()
      arr = arr.filter((s) => s.title.toLowerCase().includes(ql) || s.chapters.some((c) => matchesSearch(c, q)))
    }
    // Favorites view (normal): in-app favorites — favorited SERIES as their group,
    // plus chapters favorited on their own as single-chapter entries that open the
    // chapter directly. No dependence on the folder-move/favlist system.
    if (favActive) {
      const favS = settings.normalFavSeries ?? []
      const favC = settings.normalFavChapters ?? []
      const favGroups = arr.filter((s) => favS.includes(s.key) || onlineNormalFavKeys.has(titleKey(s.title)))
      const covered = new Set(favGroups.flatMap((s) => s.chapters.map((c) => c.id)))
      const chapEntries: SeriesGroup[] = []
      for (const s of arr) {
        if (favGroups.includes(s)) continue
        const infos = analyzeSeries(s.chapters, s.title, settings.normalChapterScheme)
        for (const ci of infos) {
          if (!favC.includes(ci.work.id) || covered.has(ci.work.id)) continue
          covered.add(ci.work.id)
          chapEntries.push({
            key: CHAP_FAV_PREFIX + ci.work.id,
            title: `${s.title} · ${ci.label}`,
            chapters: [ci.work]
          })
        }
      }
      arr = [...favGroups, ...chapEntries]
    }
    return sortSeries(arr, sort, sortDir)
  }, [
    normal,
    categoryWorks,
    normalRoots,
    favActive,
    search,
    sort,
    sortDir,
    settings.normalChapterScheme,
    settings.normalFavSeries,
    settings.normalFavChapters,
    onlineNormalFavKeys
  ])

  // Title keys of every local general-manga series, to drop online (manga-site)
  // favorites that are already downloaded.
  const localSeriesKeys = useMemo(
    () => (normal ? new Set(groupSeries(modeWorks, normalRoots).map((g) => titleKey(g.title))) : new Set<string>()),
    [normal, modeWorks, normalRoots]
  )
  // Unified favorites view: online favorites NOT in the library show as online
  // cards next to the local ones ("다운로드한 것만" toggle hides them). Per mode:
  // doujin = numeric codes, general manga = manga-site urls (matched by title).
  // The 언어 분류 below needs every online favorite's language BEFORE filtering
  // (else unknown-language entries — really Korean, say — passed as blank
  // cards). Load just code → language for all of them in one call; full
  // summaries (title / thumb / tags) are fetched for nearby pages only (below).
  const favSummaryCodes = useMemo(
    () =>
      favActive && !normal
        ? Object.values(onlineFavs)
            .filter((f) => f.favorite && /^\d+$/.test(f.code))
            .map((f) => f.code)
        : [],
    [favActive, normal, onlineFavs]
  )
  useEffect(() => {
    if (favSummaryCodes.length) void loadFavLanguages(favSummaryCodes)
  }, [favSummaryCodes])
  const sumVer = useFavSummaries([]) // bumps as languages / summaries land
  const onlineOnlyFavs = useMemo(() => {
    if (!favActive || favDownloadedOnly) return []
    // Only with 기본 (the hearts) checked — imported lists show downloaded works only.
    if (filter.kind === 'favlists' && !filter.value.includes(FAV_BASE)) return []
    const libCodes = new Set(works.map((w) => w.code).filter(Boolean) as string[])
    return Object.values(onlineFavs)
      .filter(
        (f) =>
          f.favorite &&
          isComicCode(f.code) === normal &&
          !libCodes.has(f.code) &&
          !(normal && localSeriesKeys.has(titleKey(f.title))) &&
          // The category chips apply here too, like on the local works:
          // online-only entries are coded (작품 분류), have a language
          // (언어 분류, unknown only under 미분류) and no group (그룹 분류 → 그룹 미지정).
          showUngrouped &&
          allFolders &&
          (normal || (showCoded && langPass(f.language ?? getFavLanguage(f.code) ?? null)))
      )
      .sort((a, b) => (favSort === 'rank' ? b.rank - a.rank || b.addedAt - a.addedAt : b.addedAt - a.addedAt))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [favActive, favDownloadedOnly, filter, onlineFavs, works, normal, favSort, localSeriesKeys, showCoded, showUngrouped, allFolders, langFilter, sumVer])
  // One merged favorites list (local works / series + online-only), sorted
  // together by favorite time (최근 추가순) or rating (평점 높은순), then paged.
  const favMerged = useMemo(
    () =>
      favActive
        ? mergeFavorites({ normal, works: list, series: seriesList, onlineOnly: onlineOnlyFavs, onlineFavs, normalFavAt: settings.normalFavAt ?? {}, sort: favSort })
        : null,
    [favActive, normal, list, seriesList, onlineOnlyFavs, onlineFavs, favSort, settings.normalFavAt]
  )

  const pageSize = settings.pageSize || 50
  const [page, setPage] = useState(() => useStore.getState().homePage)
  const total = favMerged ? favMerged.length : normal ? seriesList.length : list.length
  const lastPage = Math.max(0, Math.ceil(total / pageSize) - 1)
  // Persist the current page so returning to home restores it (with the scroll).
  useEffect(() => useStore.getState().setHomePage(page), [page])
  // Any list-level action (search / filter chip / sort / mode switch / layout /
  // page move) collapses an open classification panel. Panel-internal toggles
  // (language/coded/group checkboxes) aren't in the deps, so adjusting them keeps
  // the panel open.
  useEffect(() => {
    setOpenPanel(null)
  }, [search, filter, sort, libraryMode, homeLayout, page])
  // Click anywhere outside a classification panel (empty space or any other
  // control) collapses it. Clicks inside the panel/its chip stay open, so
  // adjusting the checkboxes doesn't dismiss it.
  useEffect(() => {
    if (!openPanel) return
    const onDown = (e: MouseEvent): void => {
      if (!(e.target as HTMLElement).closest('.cat-wrap')) setOpenPanel(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [openPanel])
  // Reset to first page (top) only when the user changes the query/filter/sort —
  // never on mount/remount, and never when works count changes (delete/scan), so
  // the scroll+page stay put. Keyed on the filter signature; a ref guards the
  // first run and StrictMode's double-invoke, both of which see an unchanged key.
  const resetKey = JSON.stringify([search, filter, sort, seed, libraryMode])
  const prevKey = useRef<string | null>(null)
  useEffect(() => {
    if (prevKey.current === null || prevKey.current === resetKey) {
      prevKey.current = resetKey
      return
    }
    prevKey.current = resetKey
    setPage(0)
    useStore.getState().setHomeScroll(0)
    if (scrollRef.current) scrollRef.current.scrollTop = 0
  }, [resetKey])
  // Clamp a restored page that no longer exists (data shrank while away).
  useEffect(() => {
    if (page > lastPage) setPage(lastPage)
  }, [lastPage, page])
  // The current page as card entries: the merged favorites list, or plain
  // series (general manga) / works (doujin).
  const pageEntries = useMemo<FavEntry[]>(() => {
    const at = page * pageSize
    if (favMerged) return favMerged.slice(at, at + pageSize)
    if (normal) return seriesList.slice(at, at + pageSize).map((series) => ({ kind: 'series', series, t: 0, r: 0 }))
    return list.slice(at, at + pageSize).map((work) => ({ kind: 'local', work, t: 0, r: 0 }))
  }, [favMerged, normal, seriesList, list, page, pageSize])

  // Library selection (작품 통합 / 삭제, see SelectBar): the current page's
  // card keys, and keys → local works (a series = all its chapters).
  const selKeys = useMemo(
    () => pageEntries.flatMap((e) => (e.kind === 'local' ? [e.work.id] : e.kind === 'series' ? [e.series.key] : [])),
    [pageEntries]
  )
  const allSeries = useMemo(() => (normal ? groupSeries(works.filter((w) => (w.library ?? 'doujin') === 'normal'), normalRoots) : []), [normal, works, normalRoots])
  const selWorks = (keys: string[]): Work[] => {
    const byId = new Map(works.map((w) => [w.id, w]))
    const series = new Map(allSeries.map((g) => [g.key, g]))
    return keys.flatMap((k) => byId.get(k) ?? series.get(k)?.chapters ?? [])
  }
  // Selecting belongs to one library view: a mode switch or leaving ends it.
  const setHomeSel = useStore((s) => s.setHomeSel)
  useEffect(() => {
    setHomeSel(null)
    return () => setHomeSel(null)
  }, [libraryMode, setHomeSel])

  // Full summaries for the online cards of this page and the ones next to it,
  // so paging is instant without loading thousands up front.
  const nearbyFavCodes = useMemo(() => {
    if (!favMerged) return []
    const from = Math.max(0, (page - 1) * pageSize)
    return favMerged
      .slice(from, (page + 2) * pageSize)
      .flatMap((e) => (e.kind === 'online' && /^\d+$/.test(e.fav.code) ? [e.fav.code] : []))
  }, [favMerged, page, pageSize])
  useFavSummaries(nearbyFavCodes)

  const artistCount = useMemo(
    () => new Set(modeWorks.map((w) => w.artist).filter(Boolean)).size,
    [modeWorks]
  )
  // Favorites drawer: 기본 (the hearts) + imported favorite lists (gallery
  // codes — doujin only). All checked by default; `favUnchecked` tracks the
  // ones the user turned off, so a newly imported list shows up checked.
  const decoy = useLock((s) => s.decoy)
  const favLists = useMemo(
    () => (libraryMode === 'doujin' && !decoy ? (settings.onlineFavLists ?? []) : []),
    [settings.onlineFavLists, libraryMode, decoy]
  )
  const allFavNames = useMemo(() => [FAV_BASE, ...favLists.map((l) => l.name)], [favLists])
  const favSelected = useMemo(
    () => allFavNames.filter((n) => !favUnchecked.includes(n)),
    [allFavNames, favUnchecked]
  )
  // Filter for a drawer selection: just the hearts when there are no lists,
  // else the checked names + the union of the checked lists' codes.
  const favFilterFor = (sel: string[]): Filter =>
    favLists.length === 0 && sel.includes(FAV_BASE)
      ? { kind: 'favorites' }
      : { kind: 'favlists', value: sel, codes: favLists.filter((l) => sel.includes(l.name)).flatMap((l) => l.codes) }
  // Count reflects the checked selection (updates as lists are toggled). Normal
  // mode counts its in-app favorites (series + standalone chapters) instead.
  // Unified favorite count: local + online favorites, each favorite counted once.
  const favCount = useMemo(() => {
    if (normal) {
      const favS = settings.normalFavSeries ?? []
      const keys = new Set(onlineNormalFavKeys)
      for (const g of groupSeries(modeWorks, normalRoots)) if (favS.includes(g.key)) keys.add(titleKey(g.title))
      return keys.size + (settings.normalFavChapters?.length ?? 0)
    }
    // Hearts (list entries + uncoded local hearts) plus checked lists' downloaded works.
    const base = favSelected.includes(FAV_BASE)
    const codes = new Set(favLists.filter((l) => favSelected.includes(l.name)).flatMap((l) => l.codes))
    const ids = new Set<string>()
    for (const w of modeWorks) if ((base && w.favorite) || (w.code && codes.has(w.code))) ids.add(w.code ?? w.id)
    if (base) for (const f of Object.values(onlineFavs)) if (f.favorite && !isComicCode(f.code)) ids.add(f.code)
    return ids.size
  }, [normal, modeWorks, normalRoots, favSelected, favLists, onlineFavs, onlineNormalFavKeys, settings.normalFavSeries, settings.normalFavChapters])
  const groupCounts = useMemo(() => {
    const m: Record<string, number> = {}
    for (const w of modeWorks) for (const id of w.groups ?? []) m[id] = (m[id] ?? 0) + 1
    return m
  }, [modeWorks])

  return (
    <div
      className="home"
      ref={scrollRef}
      onScroll={(e) => useStore.getState().setHomeScroll(e.currentTarget.scrollTop)}
      style={{ ['--mw' as string]: `${settings.marginWidth}px` }}
    >
      <FloatSearch scroller={scrollRef} anchor={searchRowRef} value={query} onChange={setQuery} onEnter={() => setSearch(query.trim())} placeholder="검색 후 Enter" />
      <div className="home-head">
        <div className="badge">{libraryMode === 'normal' ? 'Manga & Webtoon' : 'Doujinshi'}</div>
        <h1>라이브러리 탐색</h1>

        <div className="search-row" ref={searchRowRef}>
          <Dropdown<SortMode>
            className="field"
            value={sort}
            onChange={setSort}
            options={(Object.keys(SORT_LABELS) as SortMode[])
              .filter((m) => !(normal && m === 'popular'))
              .map((m) => [m, SORT_LABELS[m]])}
          />
          <TagSearchInput
            value={query}
            onChange={setQuery}
            onEnter={() => setSearch(query.trim())}
            tokens={libTokens}
            placeholder="검색 후 Enter"
          />
          <button className="btn primary" onClick={() => setSearch(query.trim())} title="검색">
            <SearchIcon />
          </button>
          {sort === 'random' && (
            <button className="btn" onClick={reshuffle} title="무작위 다시 섞기">
              <SyncIcon />
            </button>
          )}
        </div>

        <div className="chips">
          <button
            className="chip layout-toggle"
            onClick={() => setHomeLayout(homeLayout === 'grid' ? 'list' : 'grid')}
            title={homeLayout === 'grid' ? '격자형' : '목록형'}
          >
            {homeLayout === 'grid' ? <GridIcon /> : <MenuIcon />}
          </button>
          <button
            className="chip layout-toggle"
            onClick={toggleSortDir}
            title={sortDir === 'asc' ? '오름차순' : '내림차순'}
          >
            <Caret up={sortDir === 'asc'} />
          </button>
          {!normal && <span className="chip-stat">작가 {artistCount}</span>}
          <Chip active={filter.kind === 'all'} onClick={() => setFilter({ kind: 'all' })}>
            전체 {normal ? seriesTotal : modeWorks.length}
          </Chip>
          <div className="cat-wrap">
            <span
              className={`chip fav-chip ${filter.kind === 'favorites' || filter.kind === 'favlists' ? 'active' : ''} ${openPanel === 'fav' ? 'open' : ''}`}
            >
              <span
                className="fav-label"
                onClick={() => {
                  // Show everything: re-check all lists.
                  setFavUnchecked([])
                  setFilter(favFilterFor(allFavNames))
                }}
              >
                <FavoriteIcon filled className="fav-ico" /> 즐겨찾기 {favCount}
              </span>
              <span className="fav-caret" onClick={() => togglePanel('fav')} title="즐겨찾기 목록">
                <Caret up={openPanel === 'fav'} />
              </span>
            </span>
            {openPanel === 'fav' && (
              <div className="cat-panel">
                {allFavNames.map((n) => (
                  <label key={n}>
                    <input
                      type="checkbox"
                      checked={!favUnchecked.includes(n)}
                      onChange={() => {
                        const nextUnchecked = favUnchecked.includes(n)
                          ? favUnchecked.filter((x) => x !== n)
                          : [...favUnchecked, n]
                        setFavUnchecked(nextUnchecked)
                        const sel = allFavNames.filter((x) => !nextUnchecked.includes(x))
                        setFilter(favFilterFor(sel))
                      }}
                    />
                    <StarIcon className="txt-arrow" /> {n}
                  </label>
                ))}
              </div>
            )}
          </div>
          {favActive && (
            <FavDlToggle
              checked={favDownloadedOnly}
              onChange={setFavDownloadedOnly}
              onTitle="다운로드한 즐겨찾기만 보는 중"
              offTitle="모든 즐겨찾기 보는 중"
            />
          )}
          {favActive && <FavSortSelect value={favSort} onChange={setFavSort} />}

          {!normal && (
          <>
          <div className="cat-wrap">
            <button
              className={`chip ${!(showCoded && showUncoded) ? 'active' : ''} ${openPanel === 'cat' ? 'open' : ''}`}
              onClick={() => togglePanel('cat')}
            >
              작품 분류 <Caret up={openPanel === 'cat'} />
            </button>
            {openPanel === 'cat' && (
              <div className="cat-panel">
                <label>
                  <input type="checkbox" checked={showCoded} onChange={(e) => setShowCoded(e.target.checked)} />
                  doujin 번호 작품
                </label>
                <label>
                  <input
                    type="checkbox"
                    checked={showUncoded}
                    onChange={(e) => setShowUncoded(e.target.checked)}
                  />
                  번호 없는 작품
                </label>
              </div>
            )}
          </div>

          <div className="cat-wrap">
            <button
              className={`chip ${!allLang ? 'active' : ''} ${openPanel === 'lang' ? 'open' : ''}`}
              onClick={() => togglePanel('lang')}
            >
              언어 분류 <Caret up={openPanel === 'lang'} />
            </button>
            {openPanel === 'lang' && (
              <div className="cat-panel">
                <label>
                  <input
                    type="checkbox"
                    checked={allLang}
                    onChange={(e) => LANG_CATS.forEach((c) => setLangFilter(c, e.target.checked))}
                  />
                  전체
                </label>
                {LANG_CATS.map((c) => (
                  <label key={c}>
                    <input
                      type="checkbox"
                      checked={langFilter[c] !== false}
                      onChange={(e) => setLangFilter(c, e.target.checked)}
                    />
                    {LANG_LABELS[c]}
                  </label>
                ))}
              </div>
            )}
          </div>
          </>
          )}

          <div className="cat-wrap">
            <button className={`chip ${!allGroups ? 'active' : ''} ${openPanel === 'group' ? 'open' : ''}`} onClick={() => togglePanel('group')}>
              그룹 분류 <Caret up={openPanel === 'group'} />
            </button>
            {openPanel === 'group' && (
              <div className="cat-panel grp-panel">
                {/* Bulk toggle: every group + "그룹 미지정" on / off. */}
                <div className="cat-panel-actions">
                  <button
                    className="mini"
                    onClick={() => {
                      modeGroups.forEach((g) => setGroupFilter(g.id, true))
                      setShowUngrouped(true)
                    }}
                  >
                    전체 선택
                  </button>
                  <button
                    className="mini"
                    onClick={() => {
                      modeGroups.forEach((g) => setGroupFilter(g.id, false))
                      setShowUngrouped(false)
                    }}
                  >
                    전체 선택 해제
                  </button>
                </div>
                {modeGroups.map((g) => (
                  <label key={g.id} className="grp-row">
                    <input
                      type="checkbox"
                      checked={groupFilter[g.id] !== false}
                      onChange={(e) => setGroupFilter(g.id, e.target.checked)}
                    />
                    <GroupName id={g.id} name={g.name} />
                    <span className="grp-row-count">({groupCounts[g.id] ?? 0})</span>
                    <span
                      className="grp-row-x"
                      onClick={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        setDelGroup({ id: g.id, name: g.name })
                      }}
                      title="그룹 삭제"
                    >
                      <CloseIcon />
                    </span>
                  </label>
                ))}
                <label>
                  <input
                    type="checkbox"
                    checked={showUngrouped}
                    onChange={(e) => setShowUngrouped(e.target.checked)}
                  />
                  그룹 미지정
                </label>
                <div className="grp-create">
                  <input
                    value={newGroup}
                    placeholder="새 그룹 이름"
                    onChange={(e) => setNewGroup(e.target.value)}
                    onKeyDown={(e) => e.key === 'Enter' && submitNewGroup()}
                  />
                  <button className="mini icon" onClick={submitNewGroup} title="그룹 생성">
                    <AddIcon />
                  </button>
                </div>
              </div>
            )}
          </div>
          <div className="cat-wrap">
            <button className={`chip ${!allFolders ? 'active' : ''} ${openPanel === 'folder' ? 'open' : ''}`} onClick={() => togglePanel('folder')}>
              폴더 분류 <Caret up={openPanel === 'folder'} />
            </button>
            {openPanel === 'folder' && (
              <div className="cat-panel grp-panel">
                <div className="cat-panel-actions">
                  <button className="mini" onClick={() => setFolderFilter(Object.fromEntries(folderRows.map((f) => [f, true])))}>
                    전체 선택
                  </button>
                  <button className="mini" onClick={() => setFolderFilter(Object.fromEntries(folderRows.map((f) => [f, false])))}>
                    전체 선택 해제
                  </button>
                </div>
                {folderRows.length === 0 && <div className="cat-panel-empty">설정 › 폴더에서 라이브러리 폴더를 추가하세요</div>}
                {folderRows.map((f) => (
                  <label key={f} className="grp-row" title={f || '라이브러리 폴더 밖에 있는 작품'}>
                    <input type="checkbox" checked={folderFilter[f] !== false} onChange={(e) => setFolderFilter({ [f]: e.target.checked })} />
                    <span className="grp-row-name">{f ? (f.split(/[\\/]/).filter(Boolean).pop() ?? f) : '그 밖의 폴더'}</span>
                    <span className="grp-row-count">({folderCounts[f] ?? 0})</span>
                  </label>
                ))}
              </div>
            )}
          </div>
          {sort === 'popular' && loadingPopular && <span className="chip-stat">인기순 불러오는 중…</span>}
          {filter.kind === 'artist' && (
            <Chip active onClick={() => setFilter({ kind: 'all' })}>
              작가: {filter.value} <CloseIcon className="txt-arrow" />
            </Chip>
          )}
          {filter.kind === 'tag' && (
            <Chip active onClick={() => setFilter({ kind: 'all' })}>
              태그: {filter.value} <CloseIcon className="txt-arrow" />
            </Chip>
          )}
        </div>

        {searchTokens.length > 0 && (
          <div className="search-chips">
            {searchTokens.map((tok) => (
              <button
                key={tok}
                className="chip active search-tok"
                title="검색에서 제거"
                onClick={() => removeSearchToken(tok)}
              >
                {tokenLabel(tok)} <CloseIcon />
              </button>
            ))}
          </div>
        )}

        {progress && (
          <div className="scan-progress">
            스캔 중… {progress.scanned}개 · {progress.current}
          </div>
        )}
        {enrichProg && (
          <div className="scan-progress">
            메타 채우는 중… {enrichProg.done}/{enrichProg.total}
          </div>
        )}
        {organizeProg && (
          <div className="scan-progress">
            언어 정리 중… {organizeProg.moved}개 이동 · {organizeProg.current}
          </div>
        )}
      </div>

      <SelectBar pageKeys={selKeys} resolve={selWorks} />

      {modeWorks.length === 0 && !loading && (
        <div className="empty">
          {libraryMode === 'normal' ? (
            <>
              일반 만화 라이브러리가 비어 있습니다. <b>설정 <SettingsIcon className="txt-arrow" /></b>에서 <b>일반 만화 폴더</b>를 추가하고{' '}
              <b>라이브러리 스캔</b>을 누르세요.
            </>
          ) : (
            <>
              라이브러리가 비어 있습니다. <b>설정 <SettingsIcon className="txt-arrow" /></b>에서 폴더를 추가하고 <b>라이브러리 스캔</b>을
              누르세요.
            </>
          )}
        </div>
      )}

      {/* One card list for every view. Card type follows the entry kind; the
          container class follows the layout (+ series list styling in normal mode). */}
      <div className={homeLayout === 'grid' ? 'work-grid' : normal ? 'series-list' : 'work-list'}>
        {pageEntries.map((e) =>
          e.kind === 'local' ? (
            homeLayout === 'grid' ? <WorkGridCard key={e.work.id} work={e.work} /> : <WorkCard key={e.work.id} work={e.work} />
          ) : e.kind === 'series' ? (
            homeLayout === 'grid' ? <SeriesGridCard key={e.series.key} series={e.series} /> : <SeriesCard key={e.series.key} series={e.series} />
          ) : (
            <OnlineFavCard key={e.fav.code} fav={e.fav} layout={homeLayout === 'grid' ? 'grid' : 'list'} />
          )
        )}
      </div>

      {total > pageSize && (
        <Pager
          page={page}
          lastPage={lastPage}
          onPage={(p) => {
            setPage(p)
            useStore.getState().setHomeScroll(0)
            if (scrollRef.current) scrollRef.current.scrollTop = 0
          }}
        />
      )}
      <div className="result-count">
        {normal ? `${total}개 시리즈` : `${total}개 작품`} · {pageSize}개씩
      </div>

      {delGroup && (
        <ConfirmModal
          danger
          title={`'${delGroup.name}' 그룹을 삭제하시겠습니까?`}
          desc={
            <>
              그룹이 사라지고, 속한 작품들은 그룹 폴더 밖으로 이동합니다. 작품 자체는 삭제되지
              않습니다.
            </>
          }
          confirmLabel="삭제"
          onConfirm={() => {
            const id = delGroup.id
            setDelGroup(null)
            deleteGroup(id)
          }}
          onCancel={() => setDelGroup(null)}
        />
      )}
    </div>
  )
}

function Chip({
  active,
  onClick,
  children
}: {
  active: boolean
  onClick: () => void
  children: React.ReactNode
}): JSX.Element {
  return (
    <button className={`chip ${active ? 'active' : ''}`} onClick={onClick}>
      {children}
    </button>
  )
}
