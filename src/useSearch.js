import { ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { intervalSeconds, normalizeMatchText, songNameVariants } from './match.js'
import { createTtlCache, friendlyError } from './utils.js'

// 搜索与分页：酷我为主、网易云补充，两个平台并行取数后合并去重。
// 关键词、错误提示和页面状态由 App.vue 注入，搜索历史与首页数据通过回调触发。
export function useSearch(options = {}) {
  const {
    keyword,
    error,
    activeNav,
    hotWords,
    addSearchHistory,
    loadHotWords,
    loadGuessCovers,
    // 允许注入请求实现，便于单独验证异步搜索流程
    request = invoke,
  } = options

  // 酷我每页 20 条，网易云补充 10 条，合并后每页最多 30 条
  const SEARCH_LIMIT = 20
  const WY_SEARCH_LIMIT = 10

  const tracks = ref([])
  const loading = ref(false)
  const searched = ref(false)
  const searchPage = ref(0)
  const loadingMore = ref(false)
  const hasMore = ref(false)
  // 搜索请求序号：只接受最后一次搜索的结果，避免慢响应覆盖新结果
  let searchSeq = 0
  // 搜索结果短缓存，避免重复点搜索产生相同请求
  const searchResultCache = createTtlCache(2 * 60 * 1000, 40)
  // 当前搜索结果的来源说明，供结果页标注
  const platformLabel = ref('')

  // 单个平台的搜索页：失败按空结果处理，避免一个平台异常拖垮整次搜索
  async function fetchPage(source, q, page, limit) {
    const key = `${source}|${q}|${page}|${limit}`
    const cached = searchResultCache.get(key)
    if (cached) return cached
    try {
      const result = await request(source === 'wy' ? 'search_wy' : 'search_music', {
        keyword: q,
        limit,
        page,
      })
      const list = Array.isArray(result) ? result : []
      if (list.length) searchResultCache.set(key, list)
      return list
    } catch (_) {
      return []
    }
  }

  // 酷我搜索会混入有声书、相声、评书等非音乐内容，按来源账号、标题特征和时长过滤
  const NON_MUSIC_ARTIST = /喜马拉雅|懒人听书|酷我听书|蜻蜓|荔枝|听书/
  const NON_MUSIC_TITLE = /评书|相声|有声书|有声小说|广播剧|睡前故事|儿童故事|听书|电台|播客|脱口秀|第\s*\d+\s*[集章回]/
  function isMusicTrack(track) {
    const name = track?.name || ''
    const singer = track?.singer || ''
    if (NON_MUSIC_ARTIST.test(singer) || NON_MUSIC_ARTIST.test(name)) return false
    if (NON_MUSIC_TITLE.test(name) || NON_MUSIC_TITLE.test(singer)) return false
    // 单集超过 10 分钟基本是有声书或相声，不是歌曲
    return intervalSeconds(track?.interval) <= 600
  }

  // 平台在没有精确结果时会按模糊匹配塞入无关歌曲，歌名和歌手都对不上的直接丢掉
  function isRelevant(track, query) {
    const tokens = String(query)
      .split(/\s+/)
      .map(normalizeMatchText)
      .filter(token => token.length >= 2)
    if (!tokens.length) return true
    const name = normalizeMatchText(track?.name)
    const singer = normalizeMatchText(track?.singer)
    // 专辑名也算命中：用户直接搜专辑名时能拿到该专辑的歌
    const album = normalizeMatchText(track?.albumName)
    const hit = (text, token) => Boolean(text) && (text.includes(token) || token.includes(text))
    return tokens.some(token => hit(name, token) || hit(singer, token) || hit(album, token))
  }

  // 两个平台都有同一首歌时只保留先到的酷我版本
  function dedupeTracks(list) {
    const seen = new Set()
    return list.filter(track => {
      const key = `${normalizeMatchText(track?.name || '')}|${normalizeMatchText(track?.singer || '')}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
  }

  function scrollResultsTop() {
    document.querySelector('.content .results')?.scrollTo({ top: 0 })
  }

  async function runQuery(q, page, seq) {
    // 两个平台并行取同一页：酷我在前，网易云补充在后
    const [kwList, wyList] = await Promise.all([
      fetchPage('kw', q, page, SEARCH_LIMIT),
      fetchPage('wy', q, page, WY_SEARCH_LIMIT),
    ])
    if (seq !== searchSeq) return null
    const merged = dedupeTracks([...kwList, ...wyList])
    const filtered = merged.filter(track => isMusicTrack(track) && isRelevant(track, q))
    return { kwList, wyList, filtered }
  }

  async function fetchSearchPage(page, seq) {
    const q = keyword.value.trim()
    if (!q) return false

    let result = await runQuery(q, page, seq)
    if (!result) return false
    // 长歌名（影视主题曲等）原样搜不到时，退回主歌名再搜一次
    if (!result.filtered.length && page === 0) {
      const primary = songNameVariants(q, '')[0]
      if (primary && normalizeMatchText(primary) !== normalizeMatchText(q)) {
        const retry = await runQuery(primary, page, seq)
        if (!retry) return false
        if (retry.filtered.length) result = retry
      }
    }

    const { kwList, wyList, filtered } = result
    if (filtered.length) {
      tracks.value = filtered
      searchPage.value = page
      // 任一平台还有下一页就允许继续翻页
      hasMore.value = kwList.length >= SEARCH_LIMIT || wyList.length >= WY_SEARCH_LIMIT
      // 按当前页实际命中的平台标注来源
      const sources = new Set(filtered.map(track => track.source))
      platformLabel.value = [
        sources.has('kw') ? '酷我' : '',
        sources.has('wy') ? '网易云' : '',
      ]
        .filter(Boolean)
        .join(' / ')
      scrollResultsTop()
      return true
    }

    // 翻页时整页都被过滤掉：保留已展示的结果，只停止继续翻页
    if (page > 0) {
      hasMore.value = false
      return true
    }

    tracks.value = []
    searchPage.value = page
    hasMore.value = false
    platformLabel.value = ''
    scrollResultsTop()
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
      error.value = friendlyError(e, '搜索失败')
      tracks.value = []
      hasMore.value = false
      platformLabel.value = ''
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
      error.value = friendlyError(e, '搜索失败')
    } finally {
      if (seq === searchSeq) loadingMore.value = false
    }
  }

  // 回到搜索首页：取消进行中的搜索并清空当前关键词、结果与状态。
  // watch 触发时关键词已经是空值，不再重复赋值，避免重复重置。
  function resetToHome(clearKeyword = true) {
    if (clearKeyword) keyword.value = ''
    searchSeq += 1
    tracks.value = []
    searched.value = false
    searchPage.value = 0
    error.value = ''
    loading.value = false
    loadingMore.value = false
    hasMore.value = false
    platformLabel.value = ''
    // 启动时没取到热词的话，回到首页再试一次
    if (!hotWords.value.length) void loadHotWords()
    void loadGuessCovers()
  }

  // 清空搜索框时回到搜索首页（搜索历史），并取消进行中的搜索
  watch(keyword, value => {
    if (value.trim()) return
    resetToHome(false)
  })

  return {
    tracks,
    loading,
    searched,
    searchPage,
    loadingMore,
    hasMore,
    platformLabel,
    search,
    gotoPage,
    resetToHome,
  }
}
