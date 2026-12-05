<script setup>
import { computed, ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import Sortable from 'sortablejs'
import { pickFallbackTrack } from './match'
import { formatTime, saveJson } from './utils'
import { useLocalMusic } from './useLocalMusic'
import { usePlayer } from './usePlayer'
import { useDownloads } from './useDownloads'
import { useLibrary } from './useLibrary'
import { useGuess } from './useGuess'
import { useSearch } from './useSearch'
import { useNowPlaying } from './useNowPlaying'

// 由 vite define 注入，取打包时 package.json 的版本号
const appVersion = __APP_VERSION__

// macOS 用透明标题栏，红绿灯浮在内容上方；其他系统保留原生标题栏，不需要额外留白
if (navigator.userAgent.includes('Macintosh')) {
  document.documentElement.dataset.os = 'macos'
}

const keyword = ref('')
const searchInput = ref(null)
const error = ref('')
// 错误提示自动消失：新错误会重置计时，避免旧提示长期占屏
let errorTimer = null
watch(error, value => {
  clearTimeout(errorTimer)
  if (!value) return
  errorTimer = setTimeout(() => { error.value = '' }, 5000)
})
// 音源脚本内部的 JSON 解析错误对用户没有意义，补一句可读的说明
const displayError = computed(() => {
  const text = error.value
  if (!text) return ''
  if (/is not valid JSON/i.test(text)) {
    return `${text}（音源接口返回了非 JSON 内容，可能被限流或已失效）`
  }
  return text
})
const sourceInfo = ref(null)
const sourceResult = ref('')
const testingSource = ref(false)
const apiList = ref([])
const activeId = ref(null)
const lyricFull = ref(false)
const queueOpen = ref(false)
// 队列抽屉按需渲染，拖拽实例在打开后才挂载
const queueListEl = ref(null)
const queueDragOut = ref(false)
let queueSortable = null
let queueDragEndAt = 0

const activeNav = ref('search')
const listTab = ref('love')
const myListMain = ref(null)
const FAVORITES_KEY = 'any-music-favorites'
const SETTINGS_KEY = 'any-music-settings'
const LAST_TRACK_KEY = 'any-music-last-track'
const settings = ref({
  playMode: 'list',
  trayLyric: false,
  coverBackground: true,
  volume: 1,
  muted: false,
})

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw) Object.assign(settings.value, JSON.parse(raw))
  } catch (_) {}
  // 旧版本保存过固定为 20 的搜索数量配置，不再保留
  delete settings.value.searchLimit
  if (!['list', 'singleLoop'].includes(settings.value.playMode)) {
    settings.value.playMode = 'list'
  }
  if (typeof settings.value.trayLyric !== 'boolean') {
    settings.value.trayLyric = false
  }
  if (typeof settings.value.coverBackground !== 'boolean') {
    settings.value.coverBackground = true
  }
  // 音量限制在 0~1，兼容旧版本没有该字段的设置
  const volume = Number(settings.value.volume)
  settings.value.volume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1
  if (typeof settings.value.muted !== 'boolean') {
    settings.value.muted = false
  }
}
function updateSetting(key, value) {
  settings.value[key] = value
  saveJson(SETTINGS_KEY, settings.value)
}
// 本地存储写入失败通常是空间不足：限频提示，避免连续写入时反复弹错
let storageWarnAt = 0
function onStorageWriteFailed() {
  if (Date.now() - storageWarnAt < 15000) return
  storageWarnAt = Date.now()
  error.value = '本地数据保存失败：存储空间可能已满，请清理下载记录或历史'
}
// 音量调节：滑杆、静音按钮和 ↑/↓ 共用，调到非零时自动取消静音
function setVolume(value) {
  const next = Math.min(1, Math.max(0, value))
  updateSetting('volume', next)
  if (next > 0 && settings.value.muted) updateSetting('muted', false)
}
function onVolumeInput(event) {
  setVolume(Number(event.target.value) / 100)
}
function toggleMute() {
  if (settings.value.muted) {
    updateSetting('muted', false)
    return
  }
  // 音量为 0 时点静音按钮直接恢复到一半，避免“解了静音还是没声”
  if (settings.value.volume === 0) {
    updateSetting('volume', 0.5)
    return
  }
  updateSetting('muted', true)
}
loadSettings()

const SEARCH_HISTORY_KEY = 'any-music-search-history'
const TEMP_LIST_KEY = 'any-music-temp-list'
const hotWords = ref([])

const HOT_WORDS_KEY = 'any-music-hot-words'
const HOT_WORDS_TTL = 30 * 60 * 1000

async function loadHotWords() {
  // 先读缓存：30 分钟内直接复用，避免每次启动都请求
  let stale = []
  try {
    const cached = JSON.parse(localStorage.getItem(HOT_WORDS_KEY) || 'null')
    if (cached && Array.isArray(cached.words) && cached.words.length) {
      stale = cached.words
      if (Date.now() - Number(cached.at) < HOT_WORDS_TTL) {
        hotWords.value = stale
        return
      }
    }
  } catch (_) {}
  try {
    const words = await invoke('hot_search_words')
    if (!Array.isArray(words)) return
    const list = words.filter(word => typeof word === 'string' && word.trim())
    if (!list.length) return
    hotWords.value = list
    saveJson(HOT_WORDS_KEY, { at: Date.now(), words: list })
  } catch (_) {
    // 接口失败时沿用旧缓存，至少不空着
    if (stale.length) hotWords.value = stale
  }
}

function openSearch() {
  // 只切页面，保留上次的搜索词与结果
  activeNav.value = 'search'
  // 切回搜索页时直接聚焦输入框，符合搜索场景习惯
  nextTick(() => searchInput.value?.focus())
  void loadGuessCovers()
}

// 侧栏的四个列表入口：统一切到“我的列表”页并选中对应 tab
function openList(tab) {
  listTab.value = tab
  activeNav.value = 'favorite'
}

// 云同步（WebDAV，坚果云等）：只备份界面数据，不含下载记录、本地音乐路径和音源脚本
const SYNC_KEYS = [FAVORITES_KEY, SETTINGS_KEY, SEARCH_HISTORY_KEY, TEMP_LIST_KEY, LAST_TRACK_KEY]
// 固定使用坚果云，用户只需要决定文件夹名
const SYNC_BASE = 'https://dav.jianguoyun.com/dav/'
const DEFAULT_SYNC_FOLDER = 'any'
const syncConfig = ref({ folder: DEFAULT_SYNC_FOLDER, username: '', password: '' })
const syncDraft = ref({ folder: DEFAULT_SYNC_FOLDER, username: '', password: '' })
const syncModalOpen = ref(false)
const syncStatus = ref('')
const syncing = ref(false)

// 账号密码保存在 Rust 侧应用数据目录（0600），不写入 localStorage，
// 避免沙箱里的第三方音源脚本读取
async function loadSyncConfig() {
  try {
    const parsed = await invoke('get_sync_config')
    if (parsed && typeof parsed === 'object') {
      syncConfig.value = {
        folder: String(parsed.folder || DEFAULT_SYNC_FOLDER),
        username: String(parsed.username || ''),
        password: String(parsed.password || ''),
      }
    }
  } catch (_) {}
}

function syncUrl(config = syncConfig.value) {
  const folder = String(config.folder || '').trim().replace(/^\/+|\/+$/g, '')
  return `${SYNC_BASE}${folder ? `${folder}/` : ''}`
}
function syncConfigReady() {
  return Boolean(
    String(syncConfig.value.folder || '').trim() &&
      syncConfig.value.username.trim() &&
      syncConfig.value.password,
  )
}
function validSyncFolder(name) {
  return !/[/\\?#`]/.test(name)
}
// 弹窗里的草稿先做一次校验并归一化，保存和测试连接共用
function draftSyncConfig() {
  const folder = syncDraft.value.folder.trim().replace(/^\/+|\/+$/g, '')
  const config = {
    folder,
    username: syncDraft.value.username.trim(),
    password: syncDraft.value.password,
  }
  if (!folder || !config.username || !config.password) {
    syncStatus.value = '请填写文件夹名称、账号和应用密码'
    return null
  }
  if (!validSyncFolder(folder)) {
    syncStatus.value = '文件夹名称不能包含 / \\ ? # ` 等字符'
    return null
  }
  return config
}

function openSyncModal() {
  syncDraft.value = {
    ...syncConfig.value,
    folder: syncConfig.value.folder || DEFAULT_SYNC_FOLDER,
  }
  syncStatus.value = ''
  syncModalOpen.value = true
}
function closeSyncModal() {
  syncModalOpen.value = false
}
async function saveSyncConfig() {
  const config = draftSyncConfig()
  if (!config) return
  syncConfig.value = config
  try {
    await invoke('save_sync_config', config)
    syncModalOpen.value = false
    syncStatus.value = '已保存'
  } catch (e) {
    syncStatus.value = '保存失败：' + String(e)
  }
}
async function testSync() {
  if (syncing.value) return
  const draft = draftSyncConfig()
  if (!draft) return
  syncing.value = true
  syncStatus.value = '正在连接…'
  try {
    syncStatus.value = await invoke('webdav_test', {
      url: syncUrl(draft),
      username: draft.username,
      password: draft.password,
    })
  } catch (e) {
    syncStatus.value = '连接失败：' + String(e)
  } finally {
    syncing.value = false
  }
}

async function backupToCloud() {
  if (syncing.value) return
  if (!syncConfigReady()) {
    syncStatus.value = '请先完成云同步设置'
    return
  }
  syncing.value = true
  syncStatus.value = '正在上传…'
  try {
    const data = {}
    for (const key of SYNC_KEYS) {
      const raw = localStorage.getItem(key)
      if (raw === null) continue
      data[key] = JSON.parse(raw)
    }
    const payload = JSON.stringify({
      app: 'any-music',
      version: 1,
      exportedAt: new Date().toISOString(),
      data,
    })
    const file = await invoke('webdav_upload', {
      url: syncUrl(),
      username: syncConfig.value.username,
      password: syncConfig.value.password,
      data: payload,
    })
    syncStatus.value = `上传成功（${new Date().toLocaleString()}）${file ? `：${file}` : ''}`
  } catch (e) {
    syncStatus.value = '上传失败：' + String(e)
  } finally {
    syncing.value = false
  }
}

async function restoreFromCloud() {
  if (syncing.value) return
  if (!syncConfigReady()) {
    syncStatus.value = '请先完成云同步设置'
    return
  }
  syncing.value = true
  syncStatus.value = '正在下载…'
  try {
    const parsed = JSON.parse(await invoke('webdav_download', {
      url: syncUrl(),
      username: syncConfig.value.username,
      password: syncConfig.value.password,
    }))
    if (parsed?.app !== 'any-music' || !parsed?.data || typeof parsed.data !== 'object') {
      throw new Error('不是 Any Music 的备份文件')
    }
    // 先校验类型再写入，避免损坏的备份把本地列表变成非数组
    const entries = []
    for (const key of SYNC_KEYS) {
      const value = parsed.data[key]
      if (value === undefined) continue
      const expectArray = key === FAVORITES_KEY || key === SEARCH_HISTORY_KEY || key === TEMP_LIST_KEY
      const expectObject = key === SETTINGS_KEY || key === LAST_TRACK_KEY
      const valid = expectArray
        ? Array.isArray(value)
        : expectObject
          ? Boolean(value) && typeof value === 'object' && !Array.isArray(value)
          : true
      if (!valid) throw new Error('备份内容格式不正确')
      entries.push([key, value])
    }
    for (const [key, value] of entries) {
      localStorage.setItem(key, JSON.stringify(value))
    }
    // 重载后回到设置页，避免跳回首页
    try { sessionStorage.setItem('any-music-restore-done', '1') } catch (_) {}
    syncStatus.value = '恢复成功，正在重新载入…'
    location.reload()
  } catch (e) {
    syncStatus.value = '恢复失败：' + String(e)
    syncing.value = false
  }
}

// 本地音乐：列表持久化、导入与清空独立成 composable
const { localTracks, importLocalMusic, clearLocalTracks } = useLocalMusic(message => {
  error.value = message
})

function onLyricEscape(event) {
  if (event.key !== 'Escape') return
  if (syncModalOpen.value) {
    closeSyncModal()
    return
  }
  if (ctxMenu.value) {
    closeCtxMenu()
    return
  }
  if (queueCtx.value) {
    queueCtx.value = null
    return
  }
  if (lyricFull.value) lyricFull.value = false
  else if (queueOpen.value) queueOpen.value = false
}

// 右键其它位置时收起歌曲菜单，并屏蔽 WebView 默认菜单；输入框保留系统菜单便于粘贴
function onAppContextMenu(event) {
  closeCtxMenu()
  // 开发模式保留右键（重载/检查等），仅正式构建里全局屏蔽
  if (import.meta.env.DEV) return
  const target = event.target
  if (target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')) return
  event.preventDefault()
}

function onGlobalKeydown(event) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
  const target = event.target
  // 表单输入交给原生处理；按钮上的空格/方向键仍走全局播放控制
  if (target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]')) return
  if (updateAlert.value || syncModalOpen.value) return
  if (event.key === ' ') {
    if (event.repeat) return
    event.preventDefault()
    togglePlay()
  } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault()
    seekBy(event.key === 'ArrowLeft' ? -5 : 5)
  } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault()
    setVolume(settings.value.volume + (event.key === 'ArrowUp' ? 0.05 : -0.05))
  }
}

// 兜底记录未捕获异常：避免异步链静默失败，界面只提示一次
let globalErrorNotified = false
function reportUnhandled(reason) {
  const name = reason?.name || ''
  if (name === 'AbortError') return
  const text = reason?.message || String(reason || '未知错误')
  void invoke('debug_log', { text: `UNHANDLED ${name} ${text}` }).catch(() => {})
  if (globalErrorNotified) return
  globalErrorNotified = true
  error.value = '运行出现异常，详情已写入日志'
}
function onUnhandledRejection(event) {
  reportUnhandled(event?.reason)
}
function onWindowError(event) {
  reportUnhandled(event?.error || event?.message)
}

onMounted(() => {
  window.addEventListener('keydown', onLyricEscape)
  window.addEventListener('keydown', onGlobalKeydown)
  window.addEventListener('contextmenu', onAppContextMenu)
  window.addEventListener('click', closeCtxMenu)
  window.addEventListener('resize', closeCtxMenu)
  window.addEventListener('blur', closeCtxMenu)
  window.addEventListener('scroll', closeCtxMenu, true)
  window.addEventListener('unhandledrejection', onUnhandledRejection)
  window.addEventListener('error', onWindowError)
  window.addEventListener('storage-write-failed', onStorageWriteFailed)
  getCurrentWindow().setTheme('dark').catch(() => {})
  listen('download-progress', event => {
    onDownloadProgress(event.payload || {})
  }).then(fn => { unlistenDownload = fn }).catch(() => {})
  listen('source-update-alert', event => {
    showSourceUpdateAlert(event.payload || {})
  }).then(fn => { unlistenUpdateAlert = fn }).catch(() => {})
})

let unlistenDownload = null
let unlistenUpdateAlert = null
const updateAlert = ref(null)
// 弹窗改用原生 dialog：Esc、焦点管理、背景 inert 都由浏览器处理
const updateDialogRef = ref(null)
const syncDialogRef = ref(null)
function onDialogClick(event) {
  if (event.target !== event.currentTarget) return
  const rect = event.currentTarget.getBoundingClientRect()
  const { clientX, clientY } = event
  // 只有点在面板之外的遮罩上才关闭，避免误触面板内边距
  if (clientX < rect.left || clientX > rect.right || clientY < rect.top || clientY > rect.bottom) {
    event.currentTarget.close()
  }
}
function bindDialog(dialogRef, state) {
  watch(state, open => {
    const dialog = dialogRef.value
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    else if (!open && dialog.open) dialog.close()
  })
}
bindDialog(updateDialogRef, updateAlert)
bindDialog(syncDialogRef, syncModalOpen)

// 更新提示始终开启，按当前音源显示
function showSourceUpdateAlert(data) {
  const active = apiList.value.find(item => item.id === activeId.value)
  updateAlert.value = { name: active?.name || '', log: data?.log || '', updateUrl: data?.updateUrl || '' }
}

async function openUpdateUrl() {
  const url = updateAlert.value?.updateUrl
  if (!url) return
  try {
    await invoke('open_external_url', { url })
    updateAlert.value = null
  } catch (e) {
    error.value = String(e)
  }
}

// 播放链路（队列、音频控制、地址解析）独立成 composable
const {
  audio,
  playingList,
  currentIndex,
  current,
  displayTrack,
  isPlaying,
  currentTime,
  duration,
  extras,
  resolvedUrls,
  biliFallbackInfo,
  playSourceInfo,
  lastTrack,
  resolvingTrack,
  play,
  togglePlay,
  skip,
  seekBy,
  onSeekInput,
  onTimeUpdate,
  onLoadedMetadata,
  onEnded,
  onAudioError,
  resolveTrackUrl,
  enqueueTrack,
  playTrack,
  removeFromQueue,
  reorderQueue,
  clearQueue,
  restoreQueue,
  restoreLastTrack,
  fetchExtras,
} = usePlayer({
  error,
  sourceResult,
  settings,
  lastTrackKey: LAST_TRACK_KEY,
  getActiveId: () => activeId.value,
  getDefaultList: () => tracks.value,
  findKwFallback,
  onPlayed: track => addRecentTrack(track),
  isGuessQueue: list => isGuessQueueList(list),
  clearGuessQueue: () => clearGuessQueueState(),
})

// 下载队列（并发控制、进度、持久化）独立成 composable
const {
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
} = useDownloads({
  resolveTrackUrl,
  fetchExtras,
  extras,
  playTrack,
})

// 收藏、最近播放、搜索历史独立成 composable
const {
  favorites,
  searchHistory,
  tempList,
  isFavorite,
  toggleFavorite,
  addRecentTrack,
  clearTempList,
  addSearchHistory,
  clearSearchHistory,
  pickSearchHistory,
} = useLibrary({
  keys: {
    favorites: FAVORITES_KEY,
    searchHistory: SEARCH_HISTORY_KEY,
    tempList: TEMP_LIST_KEY,
  },
  playingList,
  currentIndex,
  current,
  keyword,
  search: () => search(),
})

// 猜你喜欢（推荐队列、封面拼贴）独立成 composable
const {
  guessing,
  guessQueue,
  setGuessQueue,
  isGuessQueue: isGuessQueueList,
  clearGuessQueue: clearGuessQueueState,
  guessCovers,
  FALLBACK_COVERS,
  inGuessQueue,
  onGuessClick,
  playGuessYouLike,
  prefetchGuessQueue,
  loadGuessCovers,
  onGuessCoverError,
} = useGuess({
  favorites,
  tempList,
  play,
  togglePlay,
  current,
  extras,
  error,
  findKwFallback,
  resolveTrackUrl,
})

// 队列增删/排序会生成新数组；原队列是猜你喜欢时把标记换到新数组上
watch(playingList, next => {
  if (guessQueue.value) setGuessQueue(next)
})

// 搜索与分页独立成 composable
const {
  tracks,
  loading,
  searched,
  searchPage,
  loadingMore,
  hasMore,
  search,
  gotoPage,
} = useSearch({
  keyword,
  error,
  activeNav,
  hotWords,
  addSearchHistory,
  loadHotWords,
  loadGuessCovers,
})

// 当前播放展示（封面、来源、歌词、进度、播放模式）独立成 composable
const {
  currentCover,
  currentFallbackInfo,
  currentSourceLabel,
  currentLyric,
  lyricLines,
  lyricStageRef,
  progressPercent,
  playModeInfo,
  cyclePlayMode,
  currentLineIndex,
  currentLyricLine,
  onCoverError,
} = useNowPlaying({
  displayTrack,
  extras,
  biliFallbackInfo,
  playSourceInfo,
  currentTime,
  duration,
  lyricFull,
  settings,
  updateSetting,
})

// macOS 菜单栏歌词：只显示当前这一行；暂停时 currentLyricLine 不变，标题会停在暂停的那一句
let trayTitle = ''
function setTrayTitle(text) {
  const title = [...String(text || '')].slice(0, 36).join('')
  if (title === trayTitle) return
  trayTitle = title
  void invoke('set_tray_title', { title }).catch(() => {})
}
// 无时间轴的纯文本歌词不放进菜单栏，避免只显示被截断的整段文字
function trayLine() {
  return lyricLines.value.length ? currentLyricLine.value?.text || '' : ''
}
// 开关关闭时同时隐藏菜单栏图标，避免只留一个空图标
watch(
  () => settings.value.trayLyric,
  enabled => {
    void invoke('set_tray_visible', { visible: enabled }).catch(() => {})
    if (enabled) setTrayTitle(trayLine() || displayTrack.value?.name || '')
    else setTrayTitle('')
  },
  { immediate: true },
)
watch(
  [() => currentLyricLine.value?.text, () => displayTrack.value?.name],
  () => {
    if (!settings.value.trayLyric) return
    setTrayTitle(trayLine() || displayTrack.value?.name || '')
  },
  { immediate: true },
)

// 封面动态背景：按封面 URL 缓存颜色，快速切歌时丢弃过期结果
const DEFAULT_BG = '#1a1c22'
const COVER_COLOR_KEY = 'any-music-cover-colors-v3'
const bgColor = ref(DEFAULT_BG)
// 顶栏/侧栏/底栏共用封面色，转成 rgb 供 rgba() 使用
const bgRgb = computed(() => {
  const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(bgColor.value)
  if (!match) return '26, 28, 34'
  return match.slice(1).map(part => parseInt(part, 16)).join(', ')
})
const bgColorCache = new Map()
let bgColorSeq = 0
let bgColorTimer = 0
// 空白态猜你喜欢的预生成延时
let guessPrefetchTimer = 0

// 颜色缓存持久化，重启后同一封面不再重复下载取色
try {
  // 取色算法已调整，旧缓存作废
  localStorage.removeItem('any-music-cover-colors')
  localStorage.removeItem('any-music-cover-colors-v2')
  const saved = JSON.parse(localStorage.getItem(COVER_COLOR_KEY) || '{}')
  if (saved && typeof saved === 'object') {
    for (const [url, color] of Object.entries(saved)) {
      if (bgColorCache.size >= 100) break
      if (typeof url === 'string' && /^#[0-9a-f]{6}$/i.test(String(color))) {
        bgColorCache.set(url, String(color))
      }
    }
  }
} catch (_) {}

function saveCoverColors() {
  saveJson(COVER_COLOR_KEY, Object.fromEntries(bgColorCache))
}

async function loadCoverColor(cover, cacheable, seq) {
  try {
    const color = await invoke('cover_color', { url: cover })
    if (seq !== bgColorSeq || !/^#[0-9a-f]{6}$/i.test(color)) return
    if (cacheable) {
      if (bgColorCache.size >= 100) bgColorCache.delete(bgColorCache.keys().next().value)
      bgColorCache.set(cover, color)
      saveCoverColors()
    }
    bgColor.value = color
  } catch (_) {}
}

watch(
  [
    currentCover,
    () => displayTrack.value?.id,
    () => Boolean(extras.value[displayTrack.value?.id]),
    () => settings.value.coverBackground,
  ],
  () => {
    clearTimeout(bgColorTimer)
    if (!settings.value.coverBackground) {
      bgColorSeq += 1
      bgColor.value = DEFAULT_BG
      return
    }
    const track = displayTrack.value
    const cover = currentCover.value
    if (!track) {
      bgColor.value = DEFAULT_BG
      return
    }
    if (!cover) {
      // 新封面还在加载时保留上一首的颜色；确认没有封面才回到默认色
      if (extras.value[track.id]) bgColor.value = DEFAULT_BG
      return
    }
    const seq = ++bgColorSeq
    // 本地音乐封面是超长 data URL，不放进缓存，避免占满 localStorage
    const cacheable = !cover.startsWith('data:')
    const cached = cacheable ? bgColorCache.get(cover) : ''
    if (cached) {
      bgColor.value = cached
      return
    }
    // 连续切歌时只处理最后一首，避免无效的下载和取色
    bgColorTimer = setTimeout(() => {
      if (seq !== bgColorSeq || !settings.value.coverBackground) return
      void loadCoverColor(cover, cacheable, seq)
    }, 200)
  },
  { immediate: true },
)

// 歌曲右键菜单：下一首播放 / 收藏 / 下载
const ctxMenu = ref(null)
const ctxMenuEl = ref(null)
// 队列项右键菜单（只提供“从队列移除”）
const queueCtx = ref(null)
const queueCtxEl = ref(null)


function openCtxMenu(event, track) {
  event.preventDefault()
  event.stopPropagation()
  ctxMenu.value = { x: event.clientX, y: event.clientY, track }
  nextTick(() => {
    const rect = ctxMenuEl.value?.getBoundingClientRect()
    if (!rect || !ctxMenu.value) return
    ctxMenu.value.x = Math.max(8, Math.min(ctxMenu.value.x, window.innerWidth - rect.width - 8))
    ctxMenu.value.y = Math.max(8, Math.min(ctxMenu.value.y, window.innerHeight - rect.height - 8))
  })
}
function closeCtxMenu() {
  ctxMenu.value = null
  queueCtx.value = null
}
function openQueueCtxMenu(event, index) {
  event.preventDefault()
  event.stopPropagation()
  queueCtx.value = { x: event.clientX, y: event.clientY, index }
  nextTick(() => {
    const rect = queueCtxEl.value?.getBoundingClientRect()
    if (!rect || !queueCtx.value) return
    queueCtx.value.x = Math.max(8, Math.min(queueCtx.value.x, window.innerWidth - rect.width - 8))
    queueCtx.value.y = Math.max(8, Math.min(queueCtx.value.y, window.innerHeight - rect.height - 8))
  })
}
function ctxRemoveFromQueue() {
  const index = queueCtx.value?.index
  queueCtx.value = null
  if (Number.isInteger(index)) removeFromQueue(index)
}
// 本地音乐没有下载意义；已下载/下载中只展示状态，不重复触发
function ctxPlay() {
  const track = ctxMenu.value?.track
  closeCtxMenu()
  if (track) playTrack(track)
}
function ctxPlayNext() {
  enqueueTrack(ctxMenu.value?.track)
  closeCtxMenu()
}
function ctxToggleFavorite() {
  const track = ctxMenu.value?.track
  closeCtxMenu()
  if (track) toggleFavorite(track)
}
function ctxDownload() {
  const track = ctxMenu.value?.track
  closeCtxMenu()
  if (track) downloadTrack(track)
}

// 切换左侧列表时回到顶部，避免沿用上一个列表的滚动位置
watch(listTab, () => nextTick(() => myListMain.value?.scrollTo({ top: 0 })))

// 拖拽时判断指针是否已离开队列列表，用于拖出删除
function onQueueDragMove(event) {
  const point = event.touches?.[0] || event
  if (!Number.isFinite(point?.clientX)) return
  const rect = queueListEl.value?.getBoundingClientRect()
  if (!rect) return
  const margin = 12
  queueDragOut.value =
    point.clientX < rect.left - margin ||
    point.clientX > rect.right + margin ||
    point.clientY < rect.top - margin ||
    point.clientY > rect.bottom + margin
}

function removeQueueDragListeners() {
  window.removeEventListener('mousemove', onQueueDragMove, true)
  window.removeEventListener('touchmove', onQueueDragMove, true)
}

// 队列抽屉按需渲染，打开后再挂载 Sortable，关闭或卸载时销毁
let queueSortableToken = 0
// 队列为空时列表节点会被移除，重新加入歌曲后需要重新挂载拖拽
const queueHasList = computed(() => playingList.value.length > 0)
watch([queueOpen, queueHasList], async ([open, hasList]) => {
  const token = ++queueSortableToken
  queueSortable?.destroy()
  queueSortable = null
  removeQueueDragListeners()
  queueDragOut.value = false
  if (!open || !hasList) return
  await nextTick()
  // 打开后立刻关闭，或期间又开关过一次时，放弃这次挂载
  if (token !== queueSortableToken || !queueOpen.value || !queueListEl.value) return
  queueSortable = Sortable.create(queueListEl.value, {
    animation: 150,
    forceFallback: true,
    fallbackOnBody: true,
    ghostClass: 'queue-sort-ghost',
    chosenClass: 'queue-sort-chosen',
    onStart() {
      window.addEventListener('mousemove', onQueueDragMove, true)
      window.addEventListener('touchmove', onQueueDragMove, true)
    },
    onEnd(event) {
      removeQueueDragListeners()
      queueDragEndAt = Date.now()
      const outside = queueDragOut.value
      queueDragOut.value = false
      if (event.oldIndex == null) return
      if (outside) {
        removeFromQueue(event.oldIndex)
        return
      }
      if (event.newIndex == null) return
      reorderQueue(event.oldIndex, event.newIndex)
    },
  })
})

// 拖拽结束后浏览器可能补发一次 click，短暂忽略避免误切歌
function onQueueItemClick(index) {
  if (Date.now() - queueDragEndAt < 200) return
  // 点击正在播放的队列项：维持“继续”语义，不重新解析，也不把进度短暂归零
  if (index === currentIndex.value && audio.value?.getAttribute('src')) {
    if (!isPlaying.value) togglePlay()
    return
  }
  play(index, playingList.value)
}

async function findKwFallback(track) {
  const keyword = `${track.name} ${track.singer || ''}`.trim()
  if (!keyword) return null
  try {
    const list = await invoke('search_music', { keyword, limit: 10 })
    return pickFallbackTrack(list, track)
  } catch (_) {
    return null
  }
}

onBeforeUnmount(() => {
  clearTimeout(bgColorTimer)
  clearTimeout(guessPrefetchTimer)
  queueSortable?.destroy()
  queueSortable = null
  removeQueueDragListeners()
  window.removeEventListener('keydown', onLyricEscape)
  window.removeEventListener('keydown', onGlobalKeydown)
  window.removeEventListener('contextmenu', onAppContextMenu)
  window.removeEventListener('click', closeCtxMenu)
  window.removeEventListener('resize', closeCtxMenu)
  window.removeEventListener('blur', closeCtxMenu)
  window.removeEventListener('scroll', closeCtxMenu, true)
  window.removeEventListener('unhandledrejection', onUnhandledRejection)
  window.removeEventListener('error', onWindowError)
  window.removeEventListener('storage-write-failed', onStorageWriteFailed)
  if (unlistenDownload) unlistenDownload()
  if (unlistenUpdateAlert) unlistenUpdateAlert()
})

async function waitForSource(meta) {
  sourceInfo.value = { ...meta }
  sourceResult.value = '音源已加载，等待初始化…'
  for (let i = 0; i < 60; i++) {
    const initError = await invoke('get_source_error')
    if (initError) {
      sourceResult.value = '音源初始化失败：' + initError
      return
    }
    const inited = await invoke('get_source_info')
    if (inited) {
      sourceInfo.value = { ...meta, ...inited }
      // 初始化成功是正常状态，无需常驻提示
      sourceResult.value = ''
      return
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

onMounted(async () => {
  // 优先恢复完整队列；没有队列时退回上次播放的单曲
  if (!restoreQueue()) restoreLastTrack()
  void loadSyncConfig()
  try {
    if (sessionStorage.getItem('any-music-restore-done')) {
      sessionStorage.removeItem('any-music-restore-done')
      activeNav.value = 'setting'
      syncStatus.value = '恢复成功'
    }
  } catch (_) {}
  void loadHotWords()
  void loadGuessCovers()
  // 空白态提前生成猜你喜欢队列，点击播放时省去挑选等待
  guessPrefetchTimer = setTimeout(() => {
    if (activeNav.value === 'search' && !searched.value) prefetchGuessQueue()
  }, 1500)
  try {
    apiList.value = await invoke('get_api_list')
    const saved = await invoke('get_saved_source')
    if (saved) {
      activeId.value = saved.id
      await waitForSource(saved)
    }
    // 音源可能在界面就绪前就发出了更新提示，启动后补取一次
    const pendingAlert = await invoke('get_update_alert').catch(() => null)
    if (pendingAlert) showSourceUpdateAlert(pendingAlert)
  } catch (e) {
    sourceResult.value = '恢复音源失败：' + String(e)
  }
})

async function activateApi(id) {
  // 切换音源时取消可能残留的删除确认态
  clearPendingRemove()
  try {
    const meta = await invoke('set_api', { id })
    activeId.value = id
    resolvedUrls.value = {}
    await waitForSource(meta)
  } catch (e) {
    sourceResult.value = '切换音源失败：' + String(e)
  }
}

const onlineUrl = ref('')
const importingOnline = ref(false)

async function importOnline() {
  const url = onlineUrl.value.trim()
  if (!/^https?:\/\//.test(url)) {
    sourceResult.value = '请输入以 http:// 或 https:// 开头的音源地址'
    return
  }
  importingOnline.value = true
  sourceResult.value = '正在下载音源…'
  try {
    const code = await invoke('fetch_source', { url })
    if (!code.trim()) throw new Error('下载内容为空')
    const name = url.split('/').pop()?.split('?')[0] || 'online-source'
    const result = await invoke('import_api', { code, name })
    apiList.value = result.apiList
    onlineUrl.value = ''
    await activateApi(result.apiInfo.id)
  } catch (e) {
    sourceResult.value = '在线导入失败：' + String(e)
  } finally {
    importingOnline.value = false
  }
}

// 删除音源需要二次确认：首次点击只进入确认态，3 秒内再次点击才真正删除
const pendingRemoveId = ref(null)
let pendingRemoveTimer = null
function clearPendingRemove() {
  clearTimeout(pendingRemoveTimer)
  pendingRemoveId.value = null
}
function requestRemoveApi(id) {
  if (pendingRemoveId.value !== id) {
    clearPendingRemove()
    pendingRemoveId.value = id
    pendingRemoveTimer = setTimeout(clearPendingRemove, 3000)
    return
  }
  clearPendingRemove()
  void removeApi(id)
}

async function removeApi(id) {
  try {
    apiList.value = await invoke('remove_api', { ids: [id] })
    if (activeId.value === id) {
      activeId.value = null
      sourceInfo.value = null
      sourceResult.value = '已删除当前音源'
      resolvedUrls.value = {}
      biliFallbackInfo.value = {}
    }
  } catch (e) {
    error.value = '删除音源失败：' + String(e)
  }
}

const sourceStatusLabel = computed(() => {
  if (!activeId.value) return ''
  return sourceInfo.value ? '已启用' : '初始化中'
})

async function testSource() {
  if (!current.value) {
    sourceResult.value = '请先搜索并播放一首歌'
    return
  }
  testingSource.value = true
  sourceResult.value = ''
  try {
    const resolved = await resolveTrackUrl(current.value, true)
    sourceResult.value = `解析成功（${resolved.via}）：${resolved.quality} ${resolved.url}`
  } catch (e) {
    sourceResult.value = '解析失败：' + String(e)
  } finally {
    testingSource.value = false
  }
}
</script>

<template>
  <div class="app" :style="{ '--bg-color': bgColor, '--bg-rgb': bgRgb }" @click="queueOpen = false">
    <!-- 侧栏 / 播放条图标（自绘 SVG sprite） -->
    <svg class="svg-sprite" aria-hidden="true" focusable="false">
      <defs>
        <g id="icon-search" fill="currentColor">
          <path d="M308.92,54.32a180,180,0,1,0-3.16,254.6A179.48,179.48,0,0,0,308.92,54.32Zm-31.09,226A140,140,0,1,1,180,40h0a140,140,0,0,1,97.79,240.29Z" />
          <path d="M418.23,385.7,352,317.7a23,23,0,1,0-32.93,32.12l66.66,68.44A22.9,22.9,0,0,0,404.89,425a22.65,22.65,0,0,0,11.37-4.64,22.92,22.92,0,0,0,8.94-18.47A23.81,23.81,0,0,0,418.23,385.7Z" />
        </g>
        <g id="icon-love" fill="currentColor">
          <path d="M222.37,391.18a18.8,18.8,0,0,1-10.21-3l-.14-.09c-14.14-7.82-123.14-69.63-181.13-148A159.49,159.49,0,0,1,1.45,124.43c5.48-40,25.61-75,56.68-98.58C93.49-1,135.15-7.09,178.6,8.33a185.39,185.39,0,0,1,43.83,22.9,185.39,185.39,0,0,1,43.83-22.9C309.73-7.08,351.39-1,386.74,25.85c31.07,23.62,51.2,58.63,56.68,98.58A159.48,159.48,0,0,1,414,240.11C355.66,318.88,245.75,381,232.62,388.2a19.23,19.23,0,0,1-10.25,3ZM132.78,40.37c-16.59,0-34.38,4.76-51.8,18C58.42,75.52,43.79,101,39.8,130.12a117.78,117.78,0,0,0,21.78,85.42c47.15,63.67,133,116.43,160.86,132.57C250.33,332,336.15,279.21,383.3,215.54a117.77,117.77,0,0,0,21.78-85.42c-4-29.11-18.62-54.59-41.19-71.75C303.1,12.17,237.78,69.17,235,71.62a18.81,18.81,0,0,1-25.19,0C207.88,69.88,174.07,40.37,132.78,40.37Z" />
        </g>
        <g id="icon-setting" fill="currentColor">
          <path d="M248.61,314.89a94.65,94.65,0,1,1,94.65-94.65A94.76,94.76,0,0,1,248.61,314.89Zm0-149.53a54.88,54.88,0,1,0,54.88,54.88A54.94,54.94,0,0,0,248.61,165.36Z" />
          <path d="M492.33,201.89l-106-183.54A36.8,36.8,0,0,0,354.58,0H142.65a36.81,36.81,0,0,0-31.79,18.35L4.9,201.89a36.81,36.81,0,0,0,0,36.7l106,183.54a36.81,36.81,0,0,0,31.78,18.35H354.58a36.8,36.8,0,0,0,31.78-18.35l106-183.54A36.81,36.81,0,0,0,492.33,201.89ZM146.73,396.7,44.85,220.24,146.73,43.77H350.5L452.38,220.24,350.5,396.7Z" />
        </g>
        <g id="icon-clock" fill="currentColor">
          <path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zm0 18a8 8 0 1 1 0-16 8 8 0 0 1 0 16zm.5-13H11v6l5.2 3.2.8-1.3-4.5-2.7V7z" />
        </g>
        <g id="icon-folder" fill="currentColor">
          <path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z" />
        </g>
        <g id="icon-download" fill="currentColor">
          <path d="M11 3h2v9.2l3.6-3.6L18 10l-6 6-6-6 1.4-1.4L11 12.2V3zM5 19h14v2H5z" />
        </g>
        <g id="icon-volume" fill="currentColor">
          <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" />
        </g>
        <g id="icon-volume-mute" fill="currentColor">
          <path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" />
        </g>
        <g id="icon-play" fill="currentColor">
          <path d="M209.962 21.763c-88.986-51.043-161.129-9.228-161.129 93.323v756.778c0 102.653 72.144 144.414 161.129 93.419l661.462-379.344c89.016-51.061 89.016-133.789 0-184.838l-661.462-379.338z" />
        </g>
        <g id="icon-pause" fill="currentColor">
          <path d="M52.504 168.606v686.806c0 93.13 61.701 168.588 137.82 168.588 76.127 0 137.865-75.462 137.865-168.588v-686.806c0-93.085-61.738-168.577-137.865-168.577-76.119-0.030-137.82 75.492-137.82 168.577z" />
          <path d="M833.635 0c-76.112 0-137.813 75.492-137.813 168.577v686.806c0 93.13 61.701 168.558 137.813 168.558s137.861-75.433 137.861-168.558v-686.776c-0.033-93.085-61.749-168.606-137.861-168.606z" />
        </g>
        <!-- 底栏控制键：纯线性描边风格 -->
        <g id="icon-prev-line" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4.8 4.5v15" />
          <path d="M19.5 4.6v14.8L7.2 12l12.3-7.4z" />
        </g>
        <g id="icon-play-line" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M6.5 4.2v15.6L20 12 6.5 4.2z" />
        </g>
        <g id="icon-pause-line" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M7.8 4.5v15" />
          <path d="M16.2 4.5v15" />
        </g>
        <g id="icon-next-line" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19.2 4.5v15" />
          <path d="M4.5 4.6v14.8L16.8 12 4.5 4.6z" />
        </g>
        <g id="icon-heart-outline" fill="currentColor">
          <path d="M16.5,3c-1.74,0-3.41,0.81-4.5,2.09C10.91,3.81,9.24,3,7.5,3C4.42,3,2,5.42,2,8.5c0,3.78,3.4,6.86,8.55,11.54L12,21.35l1.45-1.32C18.6,15.36,22,12.28,22,8.5C22,5.42,19.58,3,16.5,3z M12.1,18.55l-0.1,0.1l-0.1-0.1C7.14,14.24,4,11.39,4,8.5C4,6.5,5.5,5,7.5,5c1.54,0,3.04,0.99,3.57,2.36h1.87C13.46,5.99,14.96,5,16.5,5c2,0,3.5,1.5,3.5,3.5C20,11.39,16.86,14.24,12.1,18.55z" />
        </g>
        <g id="icon-heart-solid" fill="currentColor">
          <path d="M12,21.35l-1.45-1.32C5.4,15.36,2,12.28,2,8.5C2,5.42,4.42,3,7.5,3c1.74,0,3.41,0.81,4.5,2.09C13.09,3.81,14.76,3,16.5,3C19.58,3,22,5.42,22,8.5c0,3.78-3.4,6.86-8.55,11.54L12,21.35z" />
        </g>
        <g id="icon-check-true" fill="currentColor">
          <path d="M400 480H48c-26.51 0-48-21.49-48-48V80c0-26.51 21.49-48 48-48h352c26.51 0 48 21.49 48 48v352c0 26.51-21.49 48-48 48zm-204.686-98.059l184-184c6.248-6.248 6.248-16.379 0-22.627l-22.627-22.627c-6.248-6.248-16.379-6.249-22.628 0L184 302.745l-70.059-70.059c-6.248-6.248-16.379-6.248-22.628 0l-22.627 22.627c-6.248 6.248-6.248 16.379 0 22.627l104 104c6.249 6.25 16.379 6.25 22.628.001z" />
        </g>
        <g id="icon-delete" fill="currentColor">
          <path d="M131.804,106.491l75.936-75.936c6.99-6.99,6.99-18.323,0-25.312c-6.99-6.99-18.322-6.99-25.312,0l-75.937,75.937L30.554,5.242c-6.99-6.99-18.322-6.99-25.312,0c-6.989,6.99-6.989,18.323,0,25.312l75.937,75.936L5.242,182.427c-6.989,6.99-6.989,18.323,0,25.312c6.99,6.99,18.322,6.99,25.312,0l75.937-75.937l75.937,75.937c6.989,6.99,18.322,6.99,25.312,0c6.99-6.99,6.99-18.322,0-25.312L131.804,106.491z" />
        </g>
        <g id="icon-eraser" fill="currentColor">
          <path d="M497.941 273.941c18.745-18.745 18.745-49.137 0-67.882l-160-160c-18.745-18.745-49.136-18.746-67.883 0l-256 256c-18.745 18.745-18.745 49.137 0 67.882l96 96A48.004 48.004 0 0 0 144 480h356c6.627 0 12-5.373 12-12v-40c0-6.627-5.373-12-12-12H355.883l142.058-142.059zm-302.627-62.627l137.373 137.373L265.373 416H150.628l-80-80 124.686-124.686z" />
        </g>
        <g id="icon-list-order" fill="currentColor">
          <path d="M5.221 12.905h18.571v3.095h-18.571zM5.221 6.714h18.571v3.095h-18.571zM5.221 19.095h12.381v3.095h-12.381zM20.697 19.095v9.286l7.738-4.643z" />
        </g>
        <g id="icon-single-loop" fill="currentColor">
          <path d="M7 7h10v3l4-4-4-4v3H5v6h2V7zm10 10H7v-3l-4 4 4 4v-3h12v-6h-2v4zm-4-2V9h-1l-2 1v1h1.5v4H13z" />
        </g>
        <g id="icon-queue" fill="currentColor">
          <path d="M2.5 4.5h19v2.6h-19V4.5zm0 5.95h19v2.6h-19v-2.6zm0 5.95h13v2.6h-13v-2.6z" />
        </g>
      </defs>
    </svg>

    <aside class="aside" @click="lyricFull = false">
      <nav class="nav" role="toolbar" aria-label="主导航">
        <button type="button" class="nav-item" :class="{ active: activeNav === 'search' }" title="搜索" @click="openSearch">
          <svg class="icon nav-icon" viewBox="0 0 425.2 425.2" aria-hidden="true"><use href="#icon-search" /></svg>
        </button>
        <button
          type="button"
          class="nav-item"
          :class="{ active: activeNav === 'favorite' && listTab === 'temp' }"
          title="最近播放"
          @click="openList('temp')"
        >
          <svg class="icon nav-icon" viewBox="1.5 1.5 21 21" aria-hidden="true"><use href="#icon-clock" /></svg>
        </button>
        <button
          type="button"
          class="nav-item"
          :class="{ active: activeNav === 'favorite' && listTab === 'love' }"
          title="我的收藏"
          @click="openList('love')"
        >
          <svg class="icon nav-icon" viewBox="0 0 444.87 391.18" aria-hidden="true"><use href="#icon-love" /></svg>
        </button>
        <button
          type="button"
          class="nav-item"
          :class="{ active: activeNav === 'favorite' && listTab === 'local' }"
          title="本地音乐"
          @click="openList('local')"
        >
          <svg class="icon nav-icon" viewBox="1.5 1.5 21 21" aria-hidden="true"><use href="#icon-folder" /></svg>
        </button>
        <button
          type="button"
          class="nav-item"
          :class="{ active: activeNav === 'favorite' && listTab === 'downloads' }"
          title="下载列表"
          @click="openList('downloads')"
        >
          <svg class="icon nav-icon" viewBox="4.5 2.5 15 19" aria-hidden="true"><use href="#icon-download" /></svg>
        </button>
        <button type="button" class="nav-item" :class="{ active: activeNav === 'setting' }" title="设置" @click="activeNav = 'setting'">
          <svg class="icon nav-icon" viewBox="0 0 493.23 436.47" aria-hidden="true"><use href="#icon-setting" /></svg>
        </button>
      </nav>
    </aside>

    <div class="workspace">
      <header class="toolbar" data-tauri-drag-region>
        <form class="search" @submit.prevent="search">
          <input ref="searchInput" v-model="keyword" type="search" placeholder="搜索歌曲、歌手，例如：周杰伦" aria-label="搜索歌曲" />
          <button type="submit" :disabled="loading || !keyword.trim()">{{ loading ? '搜索中…' : '搜索' }}</button>
        </form>
      </header>

      <main class="content" :class="{ 'content-fixed': activeNav === 'favorite' || (activeNav === 'search' && !searched) }">
        <template v-if="activeNav === 'search'">
          <div v-if="!searched" class="blank-view">
            <button class="guess-card" :class="{ 'is-playing': inGuessQueue && isPlaying }" type="button" :disabled="guessing" @click="onGuessClick">
              <span class="guess-covers" aria-hidden="true">
                <span v-for="(fallback, index) in FALLBACK_COVERS" :key="index" class="guess-tile">
                  <img class="guess-fallback" :src="fallback" alt="" />
                  <img v-if="guessCovers[index]" :key="guessCovers[index]" :src="guessCovers[index]" alt="" @error="onGuessCoverError" />
                </span>
              </span>
              <span class="guess-mask">
                <span class="guess-label">{{ guessing ? '正在挑选…' : '猜你喜欢' }}</span>
              </span>
              <span class="guess-play">
                <svg class="icon" viewBox="0 0 1024 1024" aria-hidden="true"><use :href="inGuessQueue && isPlaying ? '#icon-pause' : '#icon-play'" /></svg>
              </span>
            </button>
            <div v-if="hotWords.length || searchHistory.length" class="blank-scroll">
              <dl v-if="hotWords.length" class="blank-group">
                <dt class="blank-title"><span>热门搜索</span></dt>
                <dd
                  v-for="word in hotWords"
                  :key="'hot-' + word"
                  class="history-chip"
                  :title="word"
                  @click="pickSearchHistory(word)"
                >{{ word }}</dd>
              </dl>
              <dl v-if="searchHistory.length" class="blank-group">
                <dt class="blank-title">
                  <span>历史搜索</span>
                  <span class="history-clear" aria-label="清空历史搜索" @click="clearSearchHistory">
                    <svg viewBox="0 0 512 512" aria-hidden="true"><use href="#icon-eraser" /></svg>
                  </span>
                </dt>
                <dd
                  v-for="(word, index) in searchHistory"
                  :key="index + word"
                  class="history-chip"
                  :title="word"
                  @click="pickSearchHistory(word)"
                >{{ word }}</dd>
              </dl>
            </div>
            <div v-else class="blank-label"><p>输入歌名开始搜索</p></div>
          </div>
          <div v-else-if="!tracks.length && !loading && !error" class="empty">
            <div class="empty-icon">♪</div>
            <h2>没有找到相关歌曲</h2>
            <p>搜索走所选平台；播放时自动用已启用音源解析，失败则回退平台直连。</p>
          </div>
          <div v-else class="song-list">
            <div class="temp-toolbar">
              <span>共 {{ tracks.length }} 首</span>
              <div class="temp-actions">
                <button type="button" class="lx-btn" @click="play(0, tracks)">播放全部</button>
              </div>
            </div>
            <div class="result-head">
              <span class="col-index">#</span>
              <span class="col-name">歌曲名</span>
              <span class="col-singer">歌手</span>
              <span class="col-album">专辑</span>
              <span class="col-time">时长</span>
            </div>
            <ul class="results">
              <li
                v-for="(track, index) in tracks"
                :key="track.id"
                class="track song-row"
                :class="{ active: current?.id === track.id }"
                @dblclick="playTrack(track)"
                @contextmenu.prevent.stop="openCtxMenu($event, track)"
              >
                <span class="col-index">{{ index + 1 }}</span>
                <span class="col-name">
                  <span class="name-text">{{ track.name }}</span>
                </span>
                <span class="col-singer">{{ track.singer }}</span>
                <span class="col-album">{{ track.albumName || '-' }}</span>
                <span class="col-time">{{ track.interval || '--:--' }}</span>
              </li>
            </ul>
            <div class="search-pager">
              <div class="pager-actions">
                <button type="button" class="lx-btn" :disabled="searchPage === 0 || loadingMore" @click="gotoPage(searchPage - 1)">上一页</button>
                <span class="pager-page">第 {{ searchPage + 1 }} 页</span>
                <button type="button" class="lx-btn" :disabled="!hasMore || loadingMore" @click="gotoPage(searchPage + 1)">下一页</button>
              </div>
            </div>
          </div>
        </template>

        <template v-else-if="activeNav === 'favorite'">
          <div class="my-lists-page">
            <section ref="myListMain" class="my-list-main">
              <template v-if="listTab === 'temp'">
                <div v-if="tempList.length" class="temp-toolbar">
                  <span>共 {{ tempList.length }} 首</span>
                  <div class="temp-actions">
                    <button type="button" class="lx-btn" @click="play(0, tempList)">播放全部</button>
                    <button type="button" class="lx-btn" @click="clearTempList">清空</button>
                  </div>
                </div>
                <div v-if="!tempList.length" class="empty">
                  <div class="empty-icon">♪</div>
                  <h2>还没有播放记录</h2>
                  <p>播放过的歌曲会记录在这里。</p>
                </div>
                <div v-else class="song-list">
                  <div class="result-head">
                    <span class="col-index">#</span>
                    <span class="col-name">歌曲名</span>
                    <span class="col-singer">歌手</span>
                    <span class="col-album">专辑</span>
                    <span class="col-time">时长</span>
                  </div>
                  <ul class="results">
                    <li
                      v-for="(track, index) in tempList"
                      :key="track.id"
                      class="track song-row"
                      :class="{ active: current?.id === track.id }"
                      @dblclick="playTrack(track)"
                      @contextmenu.prevent.stop="openCtxMenu($event, track)"
                    >
                      <span class="col-index">{{ index + 1 }}</span>
                      <span class="col-name">
                        <span class="name-text">{{ track.name }}</span>
                      </span>
                      <span class="col-singer">{{ track.singer }}</span>
                      <span class="col-album">{{ track.albumName || '-' }}</span>
                      <span class="col-time">{{ track.interval || '--:--' }}</span>
                    </li>
                  </ul>
                </div>
              </template>

              <template v-else-if="listTab === 'love'">
                <div v-if="favorites.length" class="temp-toolbar">
                  <span>共 {{ favorites.length }} 首</span>
                  <div class="temp-actions">
                    <button type="button" class="lx-btn" @click="play(0, favorites)">播放全部</button>
                  </div>
                </div>
                <div v-if="!favorites.length" class="empty">
                  <div class="empty-icon">♡</div>
                  <h2>还没有收藏的歌曲</h2>
                  <p>在歌曲上右键选择「收藏」，歌曲会保存在本机。</p>
                </div>
                <div v-else class="song-list">
                  <div class="result-head">
                    <span class="col-index">#</span>
                    <span class="col-name">歌曲名</span>
                    <span class="col-singer">歌手</span>
                    <span class="col-album">专辑</span>
                    <span class="col-time">时长</span>
                  </div>
                  <ul class="results">
                    <li
                      v-for="(track, index) in favorites"
                      :key="track.id"
                      class="track song-row"
                      :class="{ active: current?.id === track.id }"
                      @dblclick="playTrack(track)"
                      @contextmenu.prevent.stop="openCtxMenu($event, track)"
                    >
                      <span class="col-index">{{ index + 1 }}</span>
                      <span class="col-name">
                        <span class="name-text">{{ track.name }}</span>
                      </span>
                      <span class="col-singer">{{ track.singer }}</span>
                      <span class="col-album">{{ track.albumName || '-' }}</span>
                      <span class="col-time">{{ track.interval || '--:--' }}</span>
                    </li>
                  </ul>
                </div>
              </template>

              <template v-else-if="listTab === 'local'">
                <div class="temp-toolbar">
                  <span>共 {{ localTracks.length }} 首</span>
                  <div class="temp-actions">
                    <button type="button" class="lx-btn" @click="importLocalMusic">导入本地音乐</button>
                    <button v-if="localTracks.length" type="button" class="lx-btn" @click="play(0, localTracks)">播放全部</button>
                    <button v-if="localTracks.length" type="button" class="lx-btn" @click="clearLocalTracks">清空</button>
                  </div>
                </div>
                <div v-if="!localTracks.length" class="empty">
                  <div class="empty-icon">♪</div>
                  <h2>还没有本地音乐</h2>
                  <p>点上方「导入本地音乐」，选择一个或多个音频文件。</p>
                </div>
                <div v-else class="song-list">
                  <div class="result-head">
                    <span class="col-index">#</span>
                    <span class="col-name">歌曲名</span>
                    <span class="col-singer">歌手</span>
                    <span class="col-album">专辑</span>
                    <span class="col-time">时长</span>
                  </div>
                  <ul class="results">
                    <li
                      v-for="(track, index) in localTracks"
                      :key="track.id"
                      class="track song-row"
                      :class="{ active: current?.id === track.id }"
                      @dblclick="playTrack(track)"
                      @contextmenu.prevent.stop="openCtxMenu($event, track)"
                    >
                      <span class="col-index">{{ index + 1 }}</span>
                      <span class="col-name">
                        <span class="name-text">{{ track.name }}</span>
                      </span>
                      <span class="col-singer">{{ track.singer || '-' }}</span>
                      <span class="col-album">{{ track.albumName || '-' }}</span>
                      <span class="col-time">{{ track.interval || '--:--' }}</span>
                    </li>
                  </ul>
                </div>
              </template>
              <template v-else-if="listTab === 'downloads'">
                <div v-if="downloads.length" class="temp-toolbar">
                  <span>共 {{ downloads.length }} 个任务</span>
                  <button type="button" class="lx-btn" @click="clearDownloads">清空列表</button>
                </div>
                <div v-if="!downloads.length" class="empty">
                  <div class="empty-icon">⇩</div>
                  <h2>暂无下载任务</h2>
                  <p>在歌曲上右键选择「下载」即可保存。</p>
                </div>
                <ul v-else class="download-list">
                  <li
                    v-for="item in downloads"
                    :key="item.id"
                    class="download-item"
                    :class="{ playable: item.status === 'done' && item.path }"
                    :title="item.status === 'done' && item.path ? `双击播放：${item.path}` : ''"
                    @dblclick="playDownload(item)"
                  >
                    <div class="download-info">
                      <div class="download-name">{{ item.name }}</div>
                      <div class="download-meta">{{ item.singer }}<template v-if="item.albumName"> · {{ item.albumName }}</template></div>
                    </div>
                    <div class="download-state">
                      <div class="download-bar">
                        <span :class="{ done: item.status === 'done', error: item.status === 'error' }" :style="{ width: `${item.status === 'done' ? 100 : item.progress || 0}%` }" />
                      </div>
                      <span class="download-text" :class="{ error: item.status === 'error' }" :title="item.path || item.message">{{ downloadStatusText(item) }}</span>
                    </div>
                    <button
                      v-if="item.status === 'error' && item.source"
                      class="download-action"
                      type="button"
                      @click.stop="retryDownload(item)"
                      @dblclick.stop
                    >重试</button>
                    <button
                      v-else-if="item.status === 'waiting' || item.status === 'downloading'"
                      class="download-action"
                      type="button"
                      @click.stop="cancelDownload(item.id)"
                      @dblclick.stop
                    >取消</button>
                    <button class="download-remove" type="button" title="删除任务" @click.stop="removeDownload(item.id)" @dblclick.stop>
                      <svg class="icon" viewBox="0 0 212.982 212.982" aria-hidden="true"><use href="#icon-delete" /></svg>
                    </button>
                  </li>
                </ul>
              </template>
            </section>
          </div>
        </template>

        <div v-else class="setting">
          <dl>
            <dt>音源</dt>
            <dd>
              <div v-for="api in apiList" :key="api.id" class="api-row" :class="{ active: api.id === activeId }">
                <label class="lx-check">
                  <input
                    type="radio"
                    name="apiSource"
                    :value="api.id"
                    :checked="api.id === activeId"
                    @change="activateApi(api.id)"
                  />
                  <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
                  <span class="lx-check-label">
                    {{ api.name }}
                    <span v-if="api.version" class="lx-check-desc">{{ /^\d/.test(api.version) ? `v${api.version}` : api.version }}</span>
                    <span v-if="api.id === activeId && sourceStatusLabel" class="lx-check-status">[{{ sourceStatusLabel }}]</span>
                  </span>
                </label>
                <button
                  class="api-remove"
                  :class="{ confirming: pendingRemoveId === api.id }"
                  type="button"
                  :title="pendingRemoveId === api.id ? '再次点击确认删除' : '删除'"
                  @click.stop="requestRemoveApi(api.id)"
                >
                  <span v-if="pendingRemoveId === api.id">确认删除</span>
                  <svg v-else class="icon" viewBox="0 0 212.982 212.982" aria-hidden="true"><use href="#icon-delete" /></svg>
                </button>
              </div>
              <div class="import-row">
                <input v-model="onlineUrl" class="lx-input" type="url" placeholder="音源脚本地址（http/https）" :disabled="importingOnline" @keyup.enter="importOnline" />
                <button class="lx-btn" type="button" :disabled="importingOnline || !onlineUrl.trim()" @click="importOnline">{{ importingOnline ? '导入中…' : '在线导入' }}</button>
              </div>
              <div class="source-tools">
                <button class="lx-btn" v-if="sourceInfo" type="button" :disabled="testingSource || !current" @click="testSource">{{ testingSource ? '解析中…' : '测试当前歌曲' }}</button>
              </div>
              <p class="hint">音频解析依赖第三方音源脚本，兼容洛雪音乐（LX Music）脚本格式；来源由第三方提供，使用前请确认可信。</p>
              <p v-if="sourceResult" class="source-result">{{ sourceResult }}</p>
            </dd>

            <dt>播放</dt>
            <dd>
              <label class="lx-check">
                <input
                  type="checkbox"
                  :checked="settings.trayLyric"
                  @change="updateSetting('trayLyric', $event.target.checked)"
                />
                <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
                <span class="lx-check-label">菜单栏歌词<span class="lx-check-desc">macOS 菜单栏显示当前歌词</span></span>
              </label>
              <label class="lx-check">
                <input
                  type="checkbox"
                  :checked="settings.coverBackground"
                  @change="updateSetting('coverBackground', $event.target.checked)"
                />
                <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
                <span class="lx-check-label">封面动态背景<span class="lx-check-desc">跟随封面颜色渐变背景</span></span>
              </label>
            </dd>

            <dt>数据同步</dt>
            <dd>
              <template v-if="syncConfigReady()">
                <div class="sync-head">
                  <span class="sync-label">云端</span>
                  <span class="sync-url">{{ syncUrl() }}</span>
                </div>
                <div class="source-tools">
                  <button class="lx-btn" type="button" :disabled="syncing" @click="backupToCloud">备份到云端</button>
                  <button class="lx-btn" type="button" :disabled="syncing" @click="restoreFromCloud">从云端恢复</button>
                  <button class="lx-btn" type="button" @click="openSyncModal">设置</button>
                </div>
              </template>
              <template v-else>
                <p class="hint">用坚果云在多台设备间手动同步，软件不会在后台自动同步。</p>
                <div class="source-tools">
                  <button class="lx-btn" type="button" @click="openSyncModal">配置</button>
                </div>
              </template>
              <p v-if="syncStatus" class="source-result">{{ syncStatus }}</p>
            </dd>

            <dt>关于</dt>
            <dd>
              <div class="setting-row"><span class="setting-label">名称</span><span class="setting-value">Any Music</span></div>
              <div class="setting-row"><span class="setting-label">版本</span><span class="setting-value">{{ appVersion }}</span></div>
              <div class="setting-row"><span class="setting-label">说明</span><span class="setting-value">简洁稳定的桌面音乐播放器，兼容洛雪音乐（LX Music）第三方音源脚本</span></div>
              <div class="setting-row"><span class="setting-label">作者</span><span class="setting-value">诗和远方</span></div>
            </dd>
          </dl>
        </div>
      </main>
    </div>

    <footer class="player">
      <div v-if="displayTrack" class="player-progress" :style="{ '--pct': `${progressPercent}%` }">
        <input
          class="seek-range"
          type="range"
          min="0"
          max="1000"
          step="10"
          :value="Math.round(progressPercent * 10)"
          aria-label="播放进度"
          title="拖动调整播放进度"
          @input="onSeekInput"
        />
      </div>
      <div v-if="displayTrack" class="player-time" aria-hidden="true">
        <span>{{ formatTime(currentTime) }}</span>
        <span class="time-sep">/</span>
        <span>{{ formatTime(duration) }}</span>
      </div>
      <div v-if="displayTrack" class="player-inner">
        <div class="bar-main">
          <img
            v-if="currentCover"
            class="cover cover-btn"
            :src="currentCover"
            alt=""
            referrerpolicy="no-referrer"
            @click="lyricFull = true; queueOpen = false"
            @error="onCoverError(displayTrack?.id, currentCover)"
          />
          <div v-else class="cover cover-btn placeholder" @click="lyricFull = true; queueOpen = false">♪</div>
          <div class="playing-info">
            <div class="song-line" :title="`${displayTrack.name} · ${displayTrack.singer}`">
            <span class="song-name">{{ displayTrack.name }}</span>
            <span v-if="displayTrack.singer" class="song-artist">{{ displayTrack.singer }}</span>
            <span
              v-if="currentFallbackInfo"
              class="source-hint"
              :title="`B站来源：${currentFallbackInfo.title} · ${currentFallbackInfo.singer}（${currentFallbackInfo.interval}）`"
            >B站 · {{ currentFallbackInfo.title }}</span>
            <span
              v-else-if="currentSourceLabel"
              class="source-hint"
              :title="`播放来源：${currentSourceLabel}`"
            >{{ currentSourceLabel }}</span>
          </div>
            <div v-if="resolvingTrack" class="bar-lyric resolving">正在解析播放地址…</div>
            <div v-else-if="currentLyricLine" class="bar-lyric">{{ currentLyricLine.text }}</div>
          </div>
        </div>
        <div class="bar-actions">
          <button
            type="button"
            class="bar-btn fav"
            :class="{ active: isFavorite(displayTrack) }"
            :aria-label="isFavorite(displayTrack) ? '取消收藏' : '收藏'"
            @click="toggleFavorite(displayTrack)"
          >
            <svg class="icon" viewBox="1.5 2.5 21 19" aria-hidden="true"><use :href="isFavorite(displayTrack) ? '#icon-heart-solid' : '#icon-heart-outline'" /></svg>
          </button>
          <button type="button" class="bar-btn" :aria-label="`播放模式：${playModeInfo.label}`" @click.stop="cyclePlayMode(); closeCtxMenu()">
            <svg class="icon" :viewBox="playModeInfo.box" aria-hidden="true"><use :href="playModeInfo.icon" /></svg>
            <span class="tip">{{ playModeInfo.label }}</span>
          </button>
          <button
            type="button"
            class="bar-btn"
            :class="{ active: queueOpen }"
            aria-label="播放队列"
            @click.stop="queueOpen = !queueOpen; closeCtxMenu()"
          >
            <svg class="icon" viewBox="2 4 20 16" aria-hidden="true"><use href="#icon-queue" /></svg>
            <span class="tip">播放队列</span>
          </button>
          <div class="volume">
            <button
              type="button"
              class="bar-btn"
              :aria-label="settings.muted ? '取消静音' : '静音'"
              @click.stop="toggleMute"
            >
              <svg class="icon" viewBox="2.5 2.5 19 19" aria-hidden="true"><use :href="settings.muted || settings.volume === 0 ? '#icon-volume-mute' : '#icon-volume'" /></svg>
              <span class="tip">{{ settings.muted ? '取消静音' : '静音' }}</span>
            </button>
            <input
              class="volume-range"
              type="range"
              min="0"
              max="100"
              step="1"
              :value="settings.muted ? 0 : Math.round(settings.volume * 100)"
              aria-label="音量"
              @input="onVolumeInput"
            />
          </div>
        </div>
        <div class="controls">
          <button type="button" aria-label="上一首" @click="skip(-1)">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-prev-line" /></svg>
            <span class="tip">上一首</span>
          </button>
          <button class="main-control" type="button" :aria-label="isPlaying ? '暂停' : '播放'" @click="togglePlay">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="isPlaying ? '#icon-pause-line' : '#icon-play-line'" /></svg>
            <span class="tip">{{ isPlaying ? '暂停' : '播放' }}</span>
          </button>
          <button type="button" aria-label="下一首" @click="skip(1)">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-next-line" /></svg>
            <span class="tip">下一首</span>
          </button>
        </div>
      </div>
      <div v-else class="player-inner player-idle">
        <div class="bar-main">
          <div class="cover placeholder">♪</div>
          <div class="playing-info">
            <div class="song-line"><span class="song-name">Any Music</span></div>
            <div class="bar-lyric">没有播放记录</div>
          </div>
        </div>
      </div>
    </footer>

    <Transition name="queue-drawer">
      <div v-if="queueOpen" class="queue-panel" @click.stop="closeCtxMenu">
        <div class="queue-head">
          <span>播放队列 · {{ playingList.length }} 首</span>
          <div class="queue-head-actions">
            <button v-if="playingList.length" type="button" class="queue-clear" @click="clearQueue">清空</button>
            <button type="button" class="queue-close" title="收起" aria-label="收起播放队列" @click="queueOpen = false">×</button>
          </div>
        </div>
        <ul v-if="playingList.length" ref="queueListEl" class="queue-list">
          <li
            v-for="(track, index) in playingList"
            :key="`${track.source || 'kw'}:${track.id}`"
            class="queue-item"
            :class="{ active: index === currentIndex }"
            @dblclick="onQueueItemClick(index)"
            @contextmenu.prevent.stop="openQueueCtxMenu($event, index)"
          >
            <span class="queue-index">{{ index + 1 }}</span>
            <span class="queue-name">{{ track.name }}</span>
            <span class="queue-singer">{{ track.singer }}</span>
          </li>
        </ul>
        <p v-else class="queue-empty">队列为空</p>
        <p v-if="queueDragOut" class="queue-delete-hint">松开删除</p>
      </div>
    </Transition>

    <div v-if="lyricFull && currentLyric" class="lyric-stage" data-tauri-drag-region>
      <div class="lyric-stage-top">
        <button type="button" class="lyric-stage-close" @click="lyricFull = false">收起</button>
      </div>
      <div class="lyric-stage-main">
        <img
          v-if="currentCover"
          class="lyric-stage-cover"
          :src="currentCover"
          alt=""
          referrerpolicy="no-referrer"
          @error="onCoverError(displayTrack?.id, currentCover)"
        />
        <div v-else class="lyric-stage-cover placeholder">♪</div>
        <div class="lyric-stage-title">{{ displayTrack?.name }}</div>
        <div v-if="displayTrack?.singer" class="lyric-stage-artist">{{ displayTrack?.singer }}</div>
      </div>
      <div ref="lyricStageRef" class="lyric-stage-lines">
        <template v-if="lyricLines.length">
          <div
            v-for="(line, index) in lyricLines"
            :key="`${line.time}-${index}`"
            class="lyric-stage-line"
            :class="{ active: index === currentLineIndex }"
          >{{ line.text }}</div>
        </template>
        <div v-else class="lyric-stage-line active">{{ currentLyric }}</div>
      </div>
    </div>

    <p v-if="error" class="error-toast" title="点击关闭" @click="error = ''">{{ displayError }}</p>

    <dialog ref="updateDialogRef" class="lx-modal update-alert" @close="updateAlert = null" @click="onDialogClick">
        <h2>音源「{{ updateAlert?.name }}」更新提示</h2>
        <p class="update-alert-log">{{ updateAlert?.log }}</p>
        <div class="online-footer">
          <button class="lx-btn" type="button" @click="updateAlert = null">关闭</button>
          <button v-if="updateAlert?.updateUrl" class="lx-btn lx-btn-primary" type="button" @click="openUpdateUrl">打开发布页</button>
        </div>
    </dialog>

    <dialog ref="syncDialogRef" class="lx-modal online-modal sync-modal" @close="syncModalOpen = false" @click="onDialogClick">
        <h2>云同步设置</h2>
        <div class="sync-form">
          <div class="sync-address">
            <span class="sync-address-prefix">{{ SYNC_BASE }}</span>
            <input v-model="syncDraft.folder" type="text" placeholder="any" aria-label="文件夹名称" />
          </div>
          <input v-model="syncDraft.username" class="lx-input" type="text" placeholder="账号（坚果云登录邮箱）" autocomplete="username" />
          <input v-model="syncDraft.password" class="lx-input" type="password" placeholder="应用密码" autocomplete="current-password" />
        </div>
        <p class="hint">应用密码在坚果云「账户信息 → 安全选项 → 第三方应用管理」生成。</p>
        <p class="hint">备份收藏、设置、历史搜索、最近播放和上次播放；不含下载记录、本地音乐和音源脚本。</p>
        <p v-if="syncStatus" class="source-result">{{ syncStatus }}</p>
        <div class="online-footer">
          <button class="lx-btn" type="button" :disabled="syncing" @click="testSync">测试连接</button>
          <button class="lx-btn lx-btn-primary" type="button" :disabled="syncing" @click="saveSyncConfig">保存</button>
        </div>
    </dialog>

    <div
      v-if="ctxMenu"
      ref="ctxMenuEl"
      class="ctx-menu"
      :style="{ left: `${ctxMenu.x}px`, top: `${ctxMenu.y}px` }"
      @contextmenu.prevent
    >
      <button type="button" @click="ctxPlay">播放</button>
      <button
        type="button"
        :disabled="ctxMenu.track.id === current?.id && ctxMenu.track.source === current?.source"
        @click="ctxPlayNext"
      >下一首播放</button>
      <button type="button" @click="ctxToggleFavorite">{{ isFavorite(ctxMenu.track) ? '取消收藏' : '收藏' }}</button>
      <button
        v-if="downloadStateOf(ctxMenu.track) !== 'hidden'"
        type="button"
        :disabled="downloadStateOf(ctxMenu.track) !== 'idle'"
        @click="ctxDownload"
      >{{ downloadStateOf(ctxMenu.track) === 'done' ? '已下载' : downloadStateOf(ctxMenu.track) === 'busy' ? '下载中…' : '下载' }}</button>
    </div>

    <div
      v-if="queueCtx"
      ref="queueCtxEl"
      class="ctx-menu"
      :style="{ left: `${queueCtx.x}px`, top: `${queueCtx.y}px` }"
      @contextmenu.prevent
    >
      <button type="button" @click="ctxRemoveFromQueue">从队列移除</button>
    </div>

    <audio ref="audio" @timeupdate="onTimeUpdate" @loadedmetadata="onLoadedMetadata" @play="isPlaying = true" @pause="isPlaying = false" @ended="onEnded" @error="onAudioError" />
  </div>
</template>
