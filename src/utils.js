// 与界面状态无关的纯工具函数，独立于 App.vue，便于单独测试

import { normalizeMatchText } from './match.js'

// 单个键最多 4MB，接近 localStorage 上限时提前拦截，避免写入失败后静默丢数据
const MAX_STORAGE_BYTES = 4 * 1024 * 1024

// 统一写入 localStorage：序列化或写入失败时广播事件，由界面提示用户
export function saveJson(key, value) {
  let text
  try {
    text = JSON.stringify(value)
  } catch (_) {
    notifyStorageFailed(key)
    return false
  }
  if (typeof text !== 'string' || text.length > MAX_STORAGE_BYTES) {
    notifyStorageFailed(key)
    return false
  }
  try {
    localStorage.setItem(key, text)
    return true
  } catch (_) {
    notifyStorageFailed(key)
    return false
  }
}

function notifyStorageFailed(key) {
  // 测试或非浏览器环境没有 window 时直接跳过
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent('storage-write-failed', { detail: key }))
}

// 本地数据结构版本：存储格式变更时版本号 +1，并在 MIGRATIONS 里补一条迁移
export const STORAGE_VERSION = 1
// 所有本地存储键沿用 any-music- 前缀：这是早期的历史命名，
// 改名（Some Music）时故意保留，否则收藏、队列、设置等已有数据会全部读不到
const STORAGE_VERSION_KEY = 'any-music-storage-version'
// 版本号 -> 迁移函数，启动时从旧版本逐级执行到当前版本
const MIGRATIONS = {
  1: () => {}, // 首个版本，无历史数据需要转换
}

// 统一升级本地数据；失败时保留旧版本号，下次启动重试
export function migrateStorage() {
  let current = 0
  try {
    const saved = Number(localStorage.getItem(STORAGE_VERSION_KEY))
    current = Number.isFinite(saved) && saved > 0 ? saved : 0
  } catch (_) {}
  if (current >= STORAGE_VERSION) return
  for (let version = current + 1; version <= STORAGE_VERSION; version++) {
    const migrate = MIGRATIONS[version]
    if (!migrate) continue
    try {
      migrate()
    } catch (_) {
      return
    }
  }
  try {
    localStorage.setItem(STORAGE_VERSION_KEY, String(STORAGE_VERSION))
  } catch (_) {}
}

// 会话缓存上限：按写入顺序淘汰最旧的，播放中的条目由调用方保护
export const SESSION_CACHE_LIMIT = 200

export function resolvedKey(track) {
  return `${track?.source || 'kw'}:${track?.id || ''}`
}

// 收藏/下载等持久化记录可能来自旧版本（没有 source 字段），
// 匹配时对这类记录退回按 id 比较，避免升级后旧数据全部失效。
export function sameTrack(a, b) {
  if (!a || !b) return false
  if (a.source && b.source) return a.source === b.source && a.id === b.id
  return a.id === b.id
}

export function guessTrackKey(track) {
  return `${track?.source || ''}:${track?.id || ''}`
}

export function pruneCache(object, limit = SESSION_CACHE_LIMIT, keepKeys = []) {
  let overflow = Object.keys(object).length - limit
  if (overflow <= 0) return
  for (const key of Object.keys(object)) {
    if (overflow <= 0) break
    if (keepKeys.includes(key)) continue
    delete object[key]
    overflow -= 1
  }
}

// 带 TTL 和容量上限的简单缓存，统一各处的淘汰逻辑
export function createTtlCache(ttl, limit) {
  const map = new Map()
  return {
    get(key) {
      const item = map.get(key)
      if (!item || Date.now() - item.at > ttl) return undefined
      return item.value
    },
    set(key, value) {
      if (map.size >= limit) map.delete(map.keys().next().value)
      map.set(key, { at: Date.now(), value })
    },
  }
}

// 把解析链返回的 via 收敛成播放条上的简短来源
export function sourceLabelOf(via) {
  const text = String(via || '')
  if (text.startsWith('本地')) return '本地'
  if (text.startsWith('B站')) return 'B站'
  if (text.startsWith('酷我')) return '酷我'
  if (text.startsWith('音源')) return 'LX'
  return ''
}

export function shuffleList(list) {
  const copy = list.slice()
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

// 按数字种子洗牌：同一种子结果固定，用于「每天换一批、当天内不变」的场景
export function shuffleBySeed(list, seed) {
  const copy = list.slice()
  let state = (Number(seed) || 1) >>> 0
  for (let i = copy.length - 1; i > 0; i -= 1) {
    // 线性同余生成器，足够分散且不必引入随机数库
    state = (state * 1664525 + 1013904223) >>> 0
    const j = state % (i + 1)
    ;[copy[i], copy[j]] = [copy[j], copy[i]]
  }
  return copy
}

// 本地日期转成 20261216 这样的整数，作为当天固定的洗牌种子
export function daySeed(date = new Date()) {
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate()
}

// 按链接推断保存的扩展名
export function pickExt(track, url) {
  if (track?.source === 'bili' || String(url || '').includes('/stream?')) return '.m4a'
  if (/\.flac(\?|$)/i.test(String(url || ''))) return '.flac'
  if (/\.m4a(\?|$)/i.test(String(url || ''))) return '.m4a'
  return '.mp3'
}

// Windows 文件名不能包含 \ / : * ? " < > |，也不能以空格或点结尾
function sanitizeFileNamePart(value) {
  return String(value || '')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/[\s.]+$/, '')
    .trim()
}

export function downloadFileName(track, url) {
  const name = sanitizeFileNamePart(track.name) || '未命名'
  const singer = sanitizeFileNamePart(track.singer) || '未知歌手'
  return `${name} - ${singer}${pickExt(track, url)}`
}

// 合并本地音乐列表：按路径去重，新条目统一标记为 local
export function mergeLocalTracks(existing, loaded) {
  const seen = new Set(existing.map(item => item.path))
  const added = (loaded || []).filter(item => {
    if (!item?.path || seen.has(item.path)) return false
    // 同批次内的重复路径也要过滤，避免手工多选返回重复项
    seen.add(item.path)
    return true
  }).map(item => ({ ...item, source: 'local' }))
  return [...existing, ...added]
}

// 不提供音质选择，按歌曲实际支持的档位从高到低请求。
// 不用 FLAC：macOS WKWebView 里 FLAC seek 会落到错误位置，拖动进度条后歌词与声音不同步，
// 320k 的实际听感差异很小，播放和下载都固定用 320k。
const QUALITY_RANK = ['320k', '128k']

export function pickQuality(track) {
  const types = (track?.types || []).map(item => item.type || item.kind).filter(Boolean)
  for (const level of QUALITY_RANK) {
    if (types.includes(level)) return level
  }
  // 搜索结果未标注档位时按 128k 请求
  return '128k'
}

export function normalizeUrl(value) {
  if (typeof value === 'string') return /^https?:\/\//.test(value) ? value : ''
  if (value && typeof value === 'object') {
    const url = value.url || value.pic || value.cover || value.data
    if (typeof url === 'string' && /^https?:\/\//.test(url)) return url
  }
  return ''
}

export function normalizeLyric(value) {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object' && typeof value.lyric === 'string') return value.lyric
  return ''
}

export function normalizeMusicUrl(value) {
  if (typeof value === 'string') {
    return { url: /^https?:\/\//.test(value) ? value : '', quality: '' }
  }
  if (value && typeof value === 'object' && typeof value.url === 'string') {
    return { url: value.url, quality: value.quality || '' }
  }
  return { url: '', quality: '' }
}

// 把网络/接口的原始英文错误归类成简短中文，完整信息仍由调用方决定是否写日志
// 命令错误可能是 { code, message } 结构（Rust 侧 AppError），先取出可读文本
export function errorMessage(value) {
  if (value && typeof value === 'object') return String(value.message || value.code || '')
  return String(value ?? '')
}

export function friendlyError(value, fallback = '操作失败') {
  let text = errorMessage(value).trim().replace(/^error:\s*/i, '')
  if (!text) return fallback
  if (/enotfound|nodename nor servname|name or service not known|temporary failure in name resolution|failed to lookup|dns/i.test(text)) {
    return '网络连接失败，请检查网络或域名'
  }
  if (/econnrefused|connection refused|连接被拒绝/i.test(text)) {
    return '连接被拒绝，服务可能未启动'
  }
  if (/certificate|ssl|tls|handshake/i.test(text)) {
    return '安全连接失败，请检查网络环境'
  }
  if (/timed?\s*out|timeout|超时/i.test(text)) {
    return '请求超时，请稍后重试'
  }
  const status = text.match(/HTTP\s*(?:status|code)?\s*[:：]?\s*(\d{3})/i)
  if (status) {
    const code = status[1]
    if (code === '401' || code === '403') return `访问被拒绝（HTTP ${code}），可能需要登录或地址已失效`
    if (code === '404') return '资源不存在（HTTP 404）'
    if (code === '429') return '请求过于频繁（HTTP 429），请稍后重试'
    if (code.startsWith('5')) return `服务暂时不可用（HTTP ${code}）`
    return `请求失败（HTTP ${code}）`
  }
  if (/error sending request|failed to fetch|networkerror|network error|network request failed|fetch failed/i.test(text)) {
    return '网络连接失败，请检查网络设置'
  }
  if (/invalid url|relative url|builder error|url invalid/i.test(text)) {
    return '地址无效，请检查后重试'
  }
  if (/error decoding response body|invalid json|json error/i.test(text)) {
    return '数据解析失败，服务返回的内容无法识别'
  }
  return text.length > 160 ? `${text.slice(0, 160)}…` : text
}

export function formatTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00'
  const m = Math.floor(seconds / 60)
  const s = Math.floor(seconds % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

// 播放队列循环推进：用于上一首/下一首，空列表返回 -1
export function nextQueueIndex(currentIndex, step, length) {
  if (!length) return -1
  return (currentIndex + step + length) % length
}

// 顺序播放推进：到末尾返回 -1，表示停止而不是循环
export function nextSequentialIndex(currentIndex, length) {
  const next = currentIndex + 1
  return next >= length ? -1 : next
}

// 校验本地恢复的上次播放记录，只接受带 id 的对象
export function normalizeStoredTrack(value) {
  if (!value || typeof value !== 'object' || !value.id) return null
  return value
}

// 移除队列中的某一项，返回新数组；非法下标只做浅拷贝，保证调用方拿到的不是原数组
export function removeQueueItem(list, index) {
  const copy = Array.isArray(list) ? list.slice() : []
  if (!Number.isInteger(index) || index < 0 || index >= copy.length) return copy
  copy.splice(index, 1)
  return copy
}

// 移除某一项后重新定位当前曲：
// 移除当前曲时优先播同下标的下一首，已无下一首则回到末尾上一首
export function nextIndexAfterRemove(currentIndex, removedIndex, newLength) {
  if (!Number.isInteger(newLength) || newLength <= 0) return -1
  if (currentIndex < 0) return -1
  if (removedIndex < currentIndex) return currentIndex - 1
  if (removedIndex > currentIndex) return currentIndex
  return Math.min(currentIndex, newLength - 1)
}

// 队列排序：把 from 位置的歌曲移动到 to 位置，返回新数组
export function moveQueueItem(list, from, to) {
  const copy = Array.isArray(list) ? list.slice() : []
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    from < 0 ||
    to < 0 ||
    from >= copy.length ||
    to >= copy.length ||
    from === to
  ) {
    return copy
  }
  const [item] = copy.splice(from, 1)
  copy.splice(to, 0, item)
  return copy
}

// 排序后同步当前播放下标，保证当前曲目本身不变
export function moveIndexAfterReorder(currentIndex, from, to) {
  if (currentIndex < 0) return -1
  if (from === to) return currentIndex
  if (currentIndex === from) return to
  let index = currentIndex
  if (from < currentIndex) index -= 1
  if (to <= index) index += 1
  return index
}

// 单曲播放：队列里已有则直接返回其下标，否则插到当前曲之后，不替换整个队列
export function locateOrInsertTrack(list, track, currentIndex) {
  const items = Array.isArray(list) ? list : []
  if (!track?.id) return { list: items, index: -1 }
  const key = resolvedKey(track)
  const index = items.findIndex(item => resolvedKey(item) === key)
  if (index >= 0) return { list: items, index }
  const current = Number.isInteger(currentIndex) ? currentIndex : -1
  // 播完新插入的歌后继续原队列的下一首，而不是直接跳到队尾
  const at = current >= 0 && current < items.length ? current + 1 : 0
  return {
    list: [...items.slice(0, at), { ...track }, ...items.slice(at)],
    index: at,
  }
}

// 队列持久化上限：只保存当前曲附近的一段，避免超长队列占满存储
const QUEUE_LIMIT = 200

function queueLimitOf(limit) {
  return Number.isInteger(limit) && limit > 0 ? limit : QUEUE_LIMIT
}

// 以当前曲结尾截取窗口：队列超长时也能保证恢复后仍指向同一首歌
function queueWindow(list, currentIndex, limit) {
  if (list.length <= limit) return { list, currentIndex }
  const index = currentIndex >= 0 && currentIndex < list.length ? currentIndex : 0
  const start = Math.max(0, Math.min(index - limit + 1, list.length - limit))
  return {
    list: list.slice(start, start + limit),
    currentIndex: currentIndex >= 0 ? currentIndex - start : -1,
  }
}

// 序列化队列：过滤非法条目并校正下标，供 localStorage 持久化使用
export function serializeQueue(list, currentIndex, currentTime, limit = QUEUE_LIMIT) {
  const source = Array.isArray(list) ? list : []
  const sourceIndex = Number.isInteger(currentIndex) ? currentIndex : -1
  const valid = []
  let index = -1
  for (let i = 0; i < source.length; i += 1) {
    const track = normalizeStoredTrack(source[i])
    if (!track) continue
    if (i === sourceIndex) index = valid.length
    valid.push(track)
  }
  const windowed = queueWindow(valid, index, queueLimitOf(limit))
  const time = Number(currentTime)
  return {
    list: windowed.list,
    currentIndex: windowed.currentIndex,
    currentTime: Number.isFinite(time) && time > 0 ? time : 0,
  }
}

// 解析持久化队列：容错非法 JSON、非法条目和越界下标
export function parseStoredQueue(value, limit = QUEUE_LIMIT) {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch (_) {
      return null
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const source = Array.isArray(parsed.list) ? parsed.list : []
  const sourceIndex = Number.isInteger(parsed.currentIndex) ? parsed.currentIndex : -1
  const valid = []
  const seen = new Set()
  let index = -1
  for (let i = 0; i < source.length; i += 1) {
    const track = normalizeStoredTrack(source[i])
    if (!track) continue
    // 旧数据可能残留重复项，按 source:id 去重以保证列表 key 唯一
    const key = resolvedKey(track)
    if (seen.has(key)) continue
    seen.add(key)
    if (i === sourceIndex) index = valid.length
    valid.push(track)
  }
  if (!valid.length) return null
  const windowed = queueWindow(valid, index, queueLimitOf(limit))
  const time = Number(parsed.currentTime)
  return {
    list: windowed.list,
    currentIndex: windowed.currentIndex < 0 ? 0 : windowed.currentIndex,
    currentTime: Number.isFinite(time) && time > 0 ? time : 0,
  }
}

// 歌手名拆成规范化单项：合唱歌曲按分隔符拆开，各自参与统计与计数
export function artistKeysOf(track) {
  return String(track?.singer || '')
    .split(/[/、,&，;；]/)
    .map(part => normalizeMatchText(part.trim()))
    .filter(Boolean)
}

// 候选按配额混排：每组有数量上限，同一歌手最多 cap 首、相邻两首不同歌手、同专辑最多 1 首。
// 不满足约束的候选直接丢弃，凑不满的部分由调用方的补歌机制接管
export function mixQueueGroups(groups, limit, { soft, boost } = {}) {
  const queue = []
  const artistCount = new Map()
  const albumUsed = new Set()
  let lastArtists = []
  while (queue.length < limit && groups.some(group => group.tracks.length)) {
    for (const group of groups) {
      if (queue.length >= limit) break
      // 达到配额的组直接清空，避免剩下的候选把循环一直占着
      if (group.used >= group.max) {
        group.tracks.length = 0
        continue
      }
      const track = group.tracks.shift()
      if (!track) continue
      const artists = artistKeysOf(track)
      // 常听的歌手放宽到 3 首，被跳过一次的收紧到 1 首
      let cap = 2
      if (soft?.size && artists.some(key => soft.has(key))) cap = 1
      else if (boost?.size && artists.some(key => boost.has(key))) cap = 3
      if (artists.some(key => (artistCount.get(key) || 0) >= cap)) continue
      if (artists.some(key => lastArtists.includes(key))) continue
      const album = normalizeMatchText(track.album || '')
      if (album && albumUsed.has(album)) continue
      for (const key of artists) artistCount.set(key, (artistCount.get(key) || 0) + 1)
      if (album) albumUsed.add(album)
      lastArtists = artists
      group.used += 1
      queue.push(track)
    }
  }
  return queue
}

// 补歌合并：新一批接到队尾，当前曲之前超过 keepBack 的已播曲目从头部移除。
// 返回新数组和新的当前下标，调用方据此确认仍然指向同一首
export function mergeFillQueue(list, more, currentIndex, keepBack) {
  let merged = [...list, ...more]
  let index = currentIndex
  const drop = index - keepBack
  if (drop > 0) {
    merged = merged.slice(drop)
    index -= drop
  }
  return { list: merged, index }
}

// 播放不足阈值就切走算一次跳过；拿不到播放时长时也按跳过处理（保守，不当成喜欢）
export function shouldCountSkip(playedSeconds, threshold) {
  const seconds = Number(playedSeconds)
  if (!Number.isFinite(seconds)) return true
  return seconds < threshold
}
