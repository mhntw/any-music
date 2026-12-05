import { ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { createTtlCache } from './utils'

// 搜索与分页：平台按酷我 → QQ → B站 顺序兜底，命中后分页沿用同一平台。
// 关键词、设置、错误提示由 App.vue 注入，搜索历史与首页数据通过回调触发。
export function useSearch(options = {}) {
  const { keyword, error, activeNav, hotWords, addSearchHistory, loadHotWords, loadGuessCovers } = options

  // 固定每页 20 条；不提供界面配置，避免多一个无意义的设置项
  const SEARCH_LIMIT = 20

  const tracks = ref([])
  const loading = ref(false)
  const searched = ref(false)
  const searchPage = ref(0)
  const loadingMore = ref(false)
  const hasMore = ref(false)
  // 搜索请求序号：只接受最后一次搜索的结果，避免慢响应覆盖新结果
  let searchSeq = 0
  // B 站搜索有频率风控，同一关键词短期内复用结果，减少请求次数
  const biliSearchCache = createTtlCache(3 * 60 * 1000, 40)
  // 酷我/QQ 搜索结果短缓存，避免重复点搜索产生相同请求
  const searchResultCache = createTtlCache(2 * 60 * 1000, 40)

  // 不显示平台切换：按酷我 → QQ → B站 顺序兜底，仅在“请求成功但没有结果”时降级；
  // 本次搜索命中哪个平台，后续分页就沿用哪个平台
  const SEARCH_PLATFORMS = [
    { id: 'kw', command: 'search_music' },
    { id: 'tx', command: 'search_tx' },
    { id: 'bili', command: 'search_bili' },
  ]
  let searchPlatform = 'kw'

  async function fetchPlatformPage(platform, q, page) {
    const cacheKey = `${platform.id}|${q}|${page}`
    const cache = platform.id === 'bili' ? biliSearchCache : searchResultCache
    const key = platform.id === 'bili' ? `${q}|${page}` : cacheKey
    const cached = cache.get(key)
    if (cached) return cached
    const result = await invoke(platform.command, {
      keyword: q,
      limit: SEARCH_LIMIT,
      page,
    })
    const list = Array.isArray(result) ? result : []
    if (list.length) cache.set(key, list)
    return list
  }

  async function fetchSearchPage(page, seq) {
    const q = keyword.value.trim()
    if (!q) return false
    const platforms =
      page === 0 ? SEARCH_PLATFORMS : SEARCH_PLATFORMS.filter(item => item.id === searchPlatform)
    for (const platform of platforms) {
      const list = await fetchPlatformPage(platform, q, page)
      if (seq !== searchSeq) return false
      // 第一页取第一个有结果的平台；后续分页只认本次命中的平台，空页也照常显示
      if (page > 0 || list.length) {
        searchPlatform = platform.id
        tracks.value = list
        searchPage.value = page
        hasMore.value = list.length >= SEARCH_LIMIT
        document.querySelector('.content')?.scrollTo({ top: 0 })
        return true
      }
    }
    tracks.value = []
    searchPage.value = page
    hasMore.value = false
    document.querySelector('.content')?.scrollTo({ top: 0 })
    return true
  }

  async function search() {
    const q = keyword.value.trim()
    if (!q) return
    addSearchHistory(q)
    activeNav.value = 'search'
    loading.value = true
    error.value = ''
    searched.value = true
    const seq = ++searchSeq
    try {
      await fetchSearchPage(0, seq)
    } catch (e) {
      if (seq !== searchSeq) return
      error.value = String(e)
      tracks.value = []
      hasMore.value = false
    } finally {
      if (seq === searchSeq) loading.value = false
    }
  }

  async function gotoPage(page) {
    if (page < 0 || loadingMore.value || loading.value) return
    loadingMore.value = true
    error.value = ''
    const seq = ++searchSeq
    try {
      await fetchSearchPage(page, seq)
    } catch (e) {
      if (seq !== searchSeq) return
      error.value = String(e)
    } finally {
      if (seq === searchSeq) loadingMore.value = false
    }
  }

  // 清空搜索框时回到搜索首页（搜索历史），并取消进行中的搜索
  watch(keyword, value => {
    if (value.trim()) return
    searchSeq += 1
    tracks.value = []
    searched.value = false
    error.value = ''
    loading.value = false
    loadingMore.value = false
    hasMore.value = false
    searchPlatform = 'kw'
    // 启动时没取到热词的话，回到首页再试一次
    if (!hotWords.value.length) void loadHotWords()
    void loadGuessCovers()
  })

  return {
    tracks,
    loading,
    searched,
    searchPage,
    loadingMore,
    hasMore,
    search,
    gotoPage,
  }
}
