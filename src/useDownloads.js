import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { downloadFileName, friendlyError, resolvedKey, sameTrack, saveJson } from './utils.js'

const DOWNLOADS_KEY = 'any-music-downloads'
// 下载记录只保留最近 300 条，避免长期使用占满 localStorage
const DOWNLOADS_LIMIT = 300
// 并发上限：最多同时下载 3 个，其余排队等待
const MAX_CONCURRENT_DOWNLOADS = 3

// 下载记录可能来自旧版本（没有 source），匹配用 sameTrack 兼容；
// 本次会话的取消标记一律用带来源的键，避免跨音源 id 碰撞。
// 默认来源必须和 utils 的 resolvedKey 保持一致（都回落 'kw'），
// 否则老记录算出的键与下载令牌对不上，取消和进度都会失效。
const entryKey = item => `${item?.source || 'kw'}:${item?.id || ''}`

// 下载队列：并发控制、进度、记录持久化。
// 播放地址解析与附加信息由 usePlayer 注入，记录变化会写回 localStorage。
export function useDownloads(options = {}) {
  const { resolveTrackUrl, fetchExtras, extras, playTrack, request = invoke } = options

  const downloads = ref([])
  const pendingDownloads = []
  let activeDownloadCount = 0
  // 每首歌当前这次下载的 taskId；重试会换新，避免旧任务的取消标记影响新任务
  const downloadTokens = new Map()
  let tokenSeq = 0

  function loadDownloads() {
    try {
      const raw = localStorage.getItem(DOWNLOADS_KEY)
      const parsed = raw ? JSON.parse(raw) : []
      if (Array.isArray(parsed)) {
        downloads.value = parsed
          .filter(item => item?.id && item?.name)
          .map(item => ({
            ...item,
            // 下载/排队状态不会跨启动保留，统一标记为失败
            status: ['downloading', 'waiting'].includes(item.status) ? 'error' : item.status,
          }))
          .slice(0, DOWNLOADS_LIMIT)
      }
    } catch (_) {}
  }
  function saveDownloads() {
    if (downloads.value.length > DOWNLOADS_LIMIT) {
      downloads.value = downloads.value.slice(0, DOWNLOADS_LIMIT)
    }
    saveJson(DOWNLOADS_KEY, downloads.value)
  }
  // 旧记录可能没存时长：用已下载的文件补一次，避免列表里时长空缺
  async function fillMissingDurations() {
    const paths = downloads.value
      .filter(item => item.status === 'done' && item.path && (!item.interval || item.interval === '--:--'))
      .map(item => item.path)
    if (!paths.length) return
    try {
      const rows = await request('local_durations', { paths })
      const filled = new Map((Array.isArray(rows) ? rows : []).filter(row => Array.isArray(row) && row[1]))
      if (!filled.size) return
      for (const item of downloads.value) {
        if (filled.has(item.path)) item.interval = filled.get(item.path)
      }
      saveDownloads()
    } catch (_) {}
  }

  function downloadStatusText(item) {
    if (item.status === 'downloading') return item.progress ? `${item.progress}%` : '下载中…'
    if (item.status === 'done') return '已完成'
    if (item.status === 'error') {
      if (item.message === '已取消') return '已取消'
      return item.message ? `失败：${item.message}` : '下载失败'
    }
    return '等待中'
  }

  // 任务是否仍在列表中（下载过程中可能被删除）
  function isAlive(entry) {
    return downloads.value.includes(entry)
  }

  function pumpDownloads() {
    while (activeDownloadCount < MAX_CONCURRENT_DOWNLOADS && pendingDownloads.length) {
      const { track, entry } = pendingDownloads.shift()
      if (!isAlive(entry)) continue
      activeDownloadCount += 1
      void performDownload(track, entry).finally(() => {
        activeDownloadCount -= 1
        pumpDownloads()
      })
    }
  }

  async function performDownload(track, entry) {
    if (!isAlive(entry)) return
    entry.status = 'downloading'
    entry.progress = 0
    entry.message = ''
    saveDownloads()
    let token = ''
    const key = resolvedKey(track)
    // 任务被删除、被取消，或已被新的重试任务接手时，旧任务不能再写状态
    const stale = () =>
      !isAlive(entry) ||
      entry.status !== 'downloading' ||
      (token && downloadTokens.get(key) !== token)
    try {
      const { url } = await resolveTrackUrl(track)
      // 解析期间可能已被取消或删除，不再发起真正的下载
      if (stale()) return
      await fetchExtras(track)
      // 获取封面歌词期间同样可能被取消
      if (stale()) return
      const extra = extras.value[key] || {}
      const fileName = downloadFileName(track, url)
      token = `${key}#${(tokenSeq += 1)}`
      downloadTokens.set(key, token)
      const path = await request('download_music', {
        taskId: token,
        url,
        fileName,
        dir: null,
        coverUrl: extra.cover || null,
        lyric: extra.lyric || null,
        title: track.name || null,
        artist: track.singer || null,
        album: track.albumName || null,
      })
      // 下载过程中任务可能已被删除或取消，不再写回状态
      if (stale()) return
      entry.path = path
      entry.status = 'done'
      entry.progress = 100
    } catch (e) {
      if (stale()) return
      entry.status = 'error'
      entry.message = friendlyError(e)
    } finally {
      if (token && downloadTokens.get(key) === token) downloadTokens.delete(key)
    }
    saveDownloads()
  }

  // 本地音乐没有下载意义；已下载/下载中只展示状态，不重复触发
  function downloadStateOf(track) {
    if (!track || track.source === 'local') return 'hidden'
    const item = downloads.value.find(entry => sameTrack(entry, track))
    if (!item) return 'idle'
    if (item.status === 'done') return 'done'
    if (item.status === 'waiting' || item.status === 'downloading') return 'busy'
    return 'idle'
  }

  function downloadTrack(track) {
    if (!track?.id) return
    if (downloadStateOf(track) !== 'idle') return

    let entry = downloads.value.find(item => sameTrack(item, track))
    if (!entry) {
      downloads.value.unshift({
        id: track.id,
        name: track.name,
        singer: track.singer,
        albumName: track.albumName || '',
        // 记录来源信息，失败后可以直接重试
        source: track.source || '',
        songmid: track.songmid || '',
        interval: track.interval || '',
        img: track.img || '',
        status: 'waiting',
        progress: 0,
        path: '',
        message: '',
      })
      // 取回数组里的响应式引用，后续状态更新才能触发界面刷新
      entry = downloads.value[0]
    }
    entry.source = track.source || entry.source || ''
    entry.songmid = track.songmid || entry.songmid || ''
    entry.interval = track.interval || entry.interval || ''
    entry.img = track.img || entry.img || ''
    entry.status = 'waiting'
    entry.progress = 0
    entry.message = ''
    saveDownloads()
    pendingDownloads.push({ track: { ...track }, entry })
    pumpDownloads()
  }

  // 点击已下载的文件：和本地音乐列表一致，插到当前曲之后播放，不替换整个队列
  function playDownload(item) {
    if (item.status !== 'done' || !item.path) return
    const track = {
      id: item.id,
      name: item.name,
      singer: item.singer,
      albumName: item.albumName || '',
      interval: item.interval || '',
      source: 'local',
      path: item.path,
    }
    playTrack(track)
  }

  // 停止排队或进行中的任务，不改列表记录；key 为带来源的键
  function stopDownload(key) {
    const index = pendingDownloads.findIndex(job => entryKey(job.entry) === key)
    if (index >= 0) pendingDownloads.splice(index, 1)
    const token = downloadTokens.get(key)
    if (token) void request('cancel_download', { taskId: token }).catch(() => {})
    downloadTokens.delete(key)
  }

  // 取消下载：保留记录并标记为已取消，便于重试
  function cancelDownload(item) {
    if (!item) return
    const entry = downloads.value.find(candidate => sameTrack(candidate, item))
    if (!entry || !['waiting', 'downloading'].includes(entry.status)) return
    stopDownload(entryKey(entry))
    entry.status = 'error'
    entry.message = '已取消'
    saveDownloads()
  }

  // 失败任务重试：用记录里保存的来源信息重新走一遍下载
  function retryDownload(item) {
    if (!item || item.status !== 'error' || !item.source) return
    downloadTrack({
      id: item.id,
      name: item.name,
      singer: item.singer,
      albumName: item.albumName || '',
      source: item.source,
      songmid: item.songmid || '',
      interval: item.interval || '',
      img: item.img || '',
    })
  }

  function removeDownload(item) {
    if (!item) return
    stopDownload(entryKey(item))
    downloads.value = downloads.value.filter(candidate => !sameTrack(candidate, item))
    saveDownloads()
  }

  function clearDownloads() {
    for (const id of [...downloadTokens.keys()]) stopDownload(id)
    pendingDownloads.length = 0
    downloads.value = []
    saveDownloads()
  }

  // 转发 Tauri 的下载进度事件（App.vue 负责监听）
  function onDownloadProgress(payload = {}) {
    const token = String(payload.taskId || '')
    const key = token.includes('#') ? token.slice(0, token.indexOf('#')) : token
    if (!key) return
    // 旧任务迟到的进度不覆盖新任务
    const active = downloadTokens.get(key)
    if (active && active !== token) return
    const entry = downloads.value.find(item => entryKey(item) === key)
    if (!entry) return
    entry.progress = payload.total
      ? Math.min(100, Math.round((payload.received / payload.total) * 100))
      : 0
  }

  loadDownloads()
  void fillMissingDurations()

  return {
    downloads,
    downloadStatusText,
    downloadStateOf,
    downloadTrack,
    playDownload,
    cancelDownload,
    retryDownload,
    removeDownload,
    clearDownloads,
    onDownloadProgress,
  }
}
