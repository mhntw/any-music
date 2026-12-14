import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { intervalSeconds } from './match.js'

const PAGE_SIZE = 20
const CACHE_TTL = 10 * 60 * 1000
// 评论缓存上限：长时间使用会打开很多首歌，只保留最近打开的若干首，避免内存持续增长
const CACHE_LIMIT = 40

// 网易云评论（只读）：热评置顶、最新分页；同一首歌缓存 10 分钟
export function useComments() {
  const open = ref(false)
  const loading = ref(false)
  const error = ref('')
  const total = ref(0)
  const hot = ref([])
  const comments = ref([])
  const more = ref(false)
  const songKey = ref('')

  const cache = new Map()
  let requestId = 0
  // 后端会过滤空评论、前端会按 id 去重，展示条数不等于接口已消费的条数，
  // 分页 offset 必须按接口实际返回的条数累计，否则会重复拉取或卡住翻页
  let nextOffset = 0

  // 热评也会出现在最新列表里，展示时按 id 去重
  const latest = computed(() => {
    const seen = new Set(hot.value.map((item) => item.id))
    return comments.value.filter((item) => !seen.has(item.id))
  })

  const keyOf = (track) => `${track?.source || ''}:${track?.id || ''}`

  function cached(key) {
    const hit = cache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > CACHE_TTL) {
      cache.delete(key)
      return null
    }
    return hit
  }

  function remember() {
    if (!songKey.value) return
    if (cache.size >= CACHE_LIMIT) {
      const now = Date.now()
      for (const [key, item] of cache) {
        if (now - item.at > CACHE_TTL) cache.delete(key)
      }
      if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value)
    }
    cache.set(songKey.value, {
      total: total.value,
      hot: hot.value,
      comments: comments.value,
      more: more.value,
      offset: nextOffset,
      at: Date.now(),
    })
  }

  function apply(data) {
    total.value = Number(data?.total) || 0
    hot.value = Array.isArray(data?.hot) ? data.hot : []
    comments.value = Array.isArray(data?.comments) ? data.comments : []
    more.value = Boolean(data?.more)
    nextOffset = comments.value.length
  }

  async function request(track, offset, append) {
    const current = ++requestId
    loading.value = true
    error.value = ''
    try {
      // wy 曲目的 id 就是网易云歌曲 id；其他来源交给后端按歌名/歌手/时长解析
      const data = await invoke('netease_comments', {
        id: track.source === 'wy' ? String(track.id || '') : null,
        name: String(track.name || ''),
        singer: String(track.singer || ''),
        duration: intervalSeconds(track.interval) || null,
        limit: PAGE_SIZE,
        offset,
      })
      if (current !== requestId) return
      if (append) {
        const page = Array.isArray(data?.comments) ? data.comments : []
        const seen = new Set(comments.value.map((item) => item.id))
        for (const item of page) {
          if (item && !seen.has(item.id)) {
            comments.value.push(item)
            seen.add(item.id)
          }
        }
        nextOffset += page.length
        more.value = Boolean(data?.more)
      } else {
        apply(data)
      }
      remember()
    } catch (err) {
      if (current === requestId) error.value = String(err || '评论加载失败')
    } finally {
      if (current === requestId) loading.value = false
    }
  }

  function openFor(track) {
    if (!track?.name) return
    const key = keyOf(track)
    if (open.value && songKey.value === key) return
    open.value = true
    error.value = ''
    // 预取还没结束时直接等结果，避免重复请求
    if (songKey.value === key && loading.value) return
    songKey.value = key
    const hit = cached(key)
    if (hit) {
      total.value = hit.total
      hot.value = hit.hot
      comments.value = hit.comments
      more.value = hit.more
      nextOffset = hit.offset || hit.comments.length
      loading.value = false
      return
    }
    total.value = 0
    hot.value = []
    comments.value = []
    more.value = false
    nextOffset = 0
    request(track, 0, false)
  }

  // 只预取首屏用于展示评论数，不展开面板
  function prefetch(track) {
    if (!track?.name) return
    const key = keyOf(track)
    if (cached(key) || (loading.value && songKey.value === key)) return
    songKey.value = key
    nextOffset = 0
    request(track, 0, false)
  }

  function close() {
    // 面板未打开时不做处理，避免页面点击误取消正在进行的预取
    if (!open.value) return
    open.value = false
    // 关闭后让进行中的请求结果失效，避免写回已关闭的面板
    requestId += 1
    loading.value = false
  }

  // 切歌时清空上一首的数据，避免评论数短暂串到新歌上
  function reset() {
    requestId += 1
    loading.value = false
    error.value = ''
    total.value = 0
    hot.value = []
    comments.value = []
    more.value = false
    nextOffset = 0
    songKey.value = ''
  }

  function loadMore(track) {
    if (!open.value || loading.value || !more.value || !track?.name) return
    request(track, nextOffset, true)
  }

  return { open, loading, error, total, hot, latest, more, openFor, prefetch, close, loadMore, reset }
}
