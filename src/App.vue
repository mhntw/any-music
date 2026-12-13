<script setup>
import { computed, reactive, ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import Sortable from 'sortablejs'
import { cleanMatchName, intervalSeconds, normalizeMatchText, pickFallbackTrack, searchSuggestionScore, splitSingers } from './match'
import { formatTime, friendlyError, resolvedKey, saveJson } from './utils'
// 常见歌曲/歌手库：100 位华语经典歌手的热门曲
import commonMusic from './assets/common-music.json'
import { useLocalMusic } from './useLocalMusic'
import { usePlayer } from './usePlayer'
import { useDownloads } from './useDownloads'
import { useLibrary } from './useLibrary'
import { useGuess } from './useGuess'
import { useSearch } from './useSearch'
import { useNowPlaying } from './useNowPlaying'
import { useComments } from './useComments'
import SongList from './SongList.vue'
import SettingPage from './SettingPage.vue'
import { createSourceSandbox } from './sourceSandbox'
import { useSource } from './useSource'

// 由 vite define 注入，取打包时 package.json 的版本号
const appVersion = __APP_VERSION__

// Android 是简化版：不提供本地音乐与下载管理（依赖桌面文件系统）
const IS_ANDROID = navigator.userAgent.includes('Android')

// macOS 用透明标题栏，红绿灯浮在内容上方；其他系统保留原生标题栏，不需要额外留白
if (navigator.userAgent.includes('Macintosh')) {
  document.documentElement.dataset.os = 'macos'
}
// Android 只有一个 WebView：音源脚本改在主 WebView 的 Worker 里运行。
// 界面据此标记平台，隐藏侧栏、下载/评论/右键菜单等桌面专属入口；具体位置由 CSS 与各组件判断。
if (IS_ANDROID) {
  document.documentElement.dataset.os = 'android'
}

// 内置常见歌曲/歌手库（热门榜单快照），用于离线搜索联想
const COMMON_SUGGESTIONS = [
  ...new Set(
    commonMusic
      .flatMap(item => [item?.name, ...splitSingers(item?.singer || '')])
      .map(item => String(item || '').trim())
      .filter(Boolean),
  ),
]

const keyword = ref('')
const searchInput = ref(null)
const error = ref('')
// 全局兜底：main.js 把未捕获的 Vue 异常和 Promise 拒绝转发到这里提示
function onAppError(event) {
  const text = String(event?.detail || '').trim()
  if (text) error.value = text
}
onMounted(() => window.addEventListener('app-error', onAppError))
onBeforeUnmount(() => window.removeEventListener('app-error', onAppError))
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
    return `${text}（音源返回的内容无法识别，可能被限流或已失效）`
  }
  return text
})
// 音源管理（列表、启停、在线导入、更新检查、解析测试）独立成 composable；
// 与播放链路的耦合通过回调传入，避免反向依赖 usePlayer
const {
  sourceResult,
  apiList,
  sourceUpdates,
  updatingSourceId,
  checkingSourceUpdates,
  activeId,
  onlineUrl,
  importingOnline,
  pendingRemoveId,
  sourceStatusLabel,
  refreshSourceError,
  loadSources,
  toggleApi,
  importOnline,
  checkSourceUpdates,
  checkSourceUpdatesManually,
  applySourceUpdate,
  requestRemoveApi,
} = useSource({
  getTrack: () => current.value || displayTrack.value,
  clearResolved: () => {
    resolvedUrls.value = {}
  },
  resetHealth: () => resetSourceHealth(),
  clearBiliFallback: () => {
    biliFallbackInfo.value = {}
  },
  showError: text => {
    error.value = text
  },
  restartSandbox: restartSourceSandbox,
})
// 设置页只读视图 + 操作集合：把音源相关的一堆 prop 收成两个对象传给 SourceSettings
const sourceView = reactive({
  list: apiList,
  activeId,
  pendingRemoveId,
  statusLabel: sourceStatusLabel,
  updates: sourceUpdates,
  updatingId: updatingSourceId,
  checkingUpdates: checkingSourceUpdates,
  onlineUrl,
  importing: importingOnline,
  result: sourceResult,
})
const sourceActions = {
  toggle: toggleApi,
  remove: requestRemoveApi,
  importSource: importOnline,
  applyUpdate: applySourceUpdate,
  check: checkSourceUpdatesManually,
  setOnlineUrl: value => {
    onlineUrl.value = value
  },
}
const lyricFull = ref(false)
const queueOpen = ref(false)
// 窄屏（移动端）下侧栏收成抽屉，由顶栏按钮开关
const navOpen = ref(false)
// 队列抽屉按需渲染，拖拽实例在打开后才挂载
const queueListEl = ref(null)
const queueDragOut = ref(false)
let queueSortable = null
let queueDragEndAt = 0

const activeNav = ref('search')
const LIST_TAB_KEY = 'any-music-list-tab'
// 记住上次所在的列表标签，点「我的音乐」时回到上次位置
const listTab = ref((() => {
  try {
    const saved = localStorage.getItem(LIST_TAB_KEY)
    if (['temp', 'love', 'local', 'downloads'].includes(saved)) return saved
  } catch (_) {}
  return 'temp'
})())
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
  // 本地音乐/下载管理入口默认隐藏，可在设置里开启
  showLocal: false,
  showDownloads: false,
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
  if (typeof settings.value.showLocal !== 'boolean') {
    settings.value.showLocal = false
  }
  if (typeof settings.value.showDownloads !== 'boolean') {
    settings.value.showDownloads = false
  }
  // Android 版不提供本地音乐与下载管理，云端同步下来的开关也一并忽略
  if (IS_ANDROID) {
    settings.value.showLocal = false
    settings.value.showDownloads = false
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
  // 关闭侧栏入口时如果正停留在该页面，回到最近播放，避免停留在看不到入口的页面
  const hiddenTab =
    (key === 'showLocal' && !value && 'local') ||
    (key === 'showDownloads' && !value && 'downloads')
  if (hiddenTab && listTab.value === hiddenTab) {
    listTab.value = 'temp'
    try {
      localStorage.setItem(LIST_TAB_KEY, 'temp')
    } catch (_) {}
  }
}
// 本地存储写入失败通常是空间不足：限频提示，避免连续写入时反复弹错
let storageWarnAt = 0
function onStorageWriteFailed() {
  if (Date.now() - storageWarnAt < 15000) return
  storageWarnAt = Date.now()
  error.value = '本地数据保存失败：存储空间可能已满，请清理下载记录、搜索历史或播放记录'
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
// 入口默认隐藏：上次停留在本地音乐/下载管理但开关已关时，回落到最近播放
if (
  (listTab.value === 'local' && !settings.value.showLocal) ||
  (listTab.value === 'downloads' && !settings.value.showDownloads)
) {
  listTab.value = 'temp'
  try {
    localStorage.setItem(LIST_TAB_KEY, 'temp')
  } catch (_) {}
}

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
  // 进入搜索主页：清空关键词与结果，并取消进行中的搜索
  activeNav.value = 'search'
  resetToHome()
  nextTick(() => searchInput.value?.focus())
}

// Android 极简版没有侧栏，顶栏按钮回到搜索主页（不主动弹出键盘）
function goHome() {
  activeNav.value = 'search'
  resetToHome()
}

// 侧栏的四个列表入口：统一切到“我的列表”页并选中对应 tab
function openList(tab) {
  listTab.value = tab
  activeNav.value = 'favorite'
  try {
    localStorage.setItem(LIST_TAB_KEY, tab)
  } catch (_) {}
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
  const previous = syncConfig.value
  try {
    await invoke('save_sync_config', config)
    syncConfig.value = config
    syncModalOpen.value = false
    syncStatus.value = '已保存'
  } catch (e) {
    syncConfig.value = previous
    syncStatus.value = '保存失败：' + friendlyError(e)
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
    syncStatus.value = '连接失败：' + friendlyError(e)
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
    syncStatus.value = '上传失败：' + friendlyError(e)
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
    const previous = entries.map(([key]) => [key, localStorage.getItem(key)])
    for (const [key, value] of entries) {
      if (!saveJson(key, value)) {
        // 恢复失败时回滚已写入的键，避免本地数据处于半新半旧状态
        for (const [savedKey, raw] of previous) {
          if (raw === null) localStorage.removeItem(savedKey)
          else localStorage.setItem(savedKey, raw)
        }
        throw new Error('本地存储空间不足，恢复已取消')
      }
    }
    // 重载后回到设置页，避免跳回首页
    try { sessionStorage.setItem('any-music-restore-done', '1') } catch (_) {}
    syncStatus.value = '恢复成功，正在重新载入…'
    location.reload()
  } catch (e) {
    syncStatus.value = '恢复失败：' + friendlyError(e)
    syncing.value = false
  }
}

// 本地音乐：列表持久化、导入与清空独立成 composable
const { localTracks, localImportMode, missingPaths, importLocalMusic, importLocalFolder, checkLocalMissing, clearLocalTracks, removeLocalTrack, removeMissingTracks } = useLocalMusic(message => {
  error.value = message
})

// 本地列表的搜索与排序只派生展示结果，不改动 localTracks 本身
const localQuery = ref('')
const localSort = ref('default')
const localView = computed(() => {
  const query = localQuery.value.trim().toLowerCase()
  const list = query
    ? localTracks.value.filter(item =>
        [item.name, item.singer, item.albumName].some(value =>
          String(value || '').toLowerCase().includes(query),
        ),
      )
    : localTracks.value
  if (localSort.value === 'default') return list
  const sorted = list.slice()
  if (localSort.value === 'duration') {
    sorted.sort((a, b) => intervalSeconds(a.interval) - intervalSeconds(b.interval))
  } else {
    const key = localSort.value === 'album' ? 'albumName' : localSort.value
    sorted.sort((a, b) => String(a[key] || '').localeCompare(String(b[key] || ''), 'zh-CN'))
  }
  return sorted
})

// 缺失路径转成与本地曲目 id 一致的集合，供列表标记使用
const localMissingIds = computed(() => new Set(missingPaths.value.map(path => `local:${path}`)))
// 每次进入本地列表时检查一次，切走再回来会刷新失效状态
const localVisible = computed(() => activeNav.value === 'favorite' && listTab.value === 'local')
watch(localVisible, visible => {
  if (visible) void checkLocalMissing()
}, { immediate: true })

// 文件夹导入的结果只在本地列表旁提示，不占用全局错误条
const localResult = ref('')

function clearLocalList() {
  clearLocalTracks()
  localQuery.value = ''
  localSort.value = 'default'
  localResult.value = ''
}

function removeMissingLocal() {
  const count = removeMissingTracks()
  if (count > 0) localResult.value = `已移除 ${count} 首缺失记录`
}

async function importLocalFolderWithResult() {
  localResult.value = ''
  const summary = await importLocalFolder()
  if (!summary) return
  const parts = [`新增 ${summary.added} 首`]
  if (summary.duplicates) parts.push(`跳过 ${summary.duplicates} 首重复`)
  if (summary.truncated) parts.push('文件较多，仅导入前 20000 首')
  localResult.value = `文件夹导入完成：${parts.join('，')}`
}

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
  // 评论抽屉在最上层，优先关它；再按一次才收起全屏歌词
  if (commentOpen.value) {
    closeComments()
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
  // main.js 已把具体错误通过 app-error 送入 error，这里只作兜底，不覆盖已有信息
  if (!error.value) error.value = '运行出现异常，详情已写入日志'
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
    error.value = '打开链接失败：' + friendlyError(e)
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
  resetSourceHealth,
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
  onPlayed: track => addRecentTrack(track),
  isGuessQueue: list => isGuessQueueList(list),
  clearGuessQueue: () => clearGuessQueueState(),
})

// Android 原生桥：播放时启动前台服务（保活 + 通知栏），暂停时停止。
// 音频焦点不用管：WebView 自己在开始出声时申请，被抢占时自动暂停媒体。
// 通知栏/锁屏上的播放、上一首、下一首通过 __androidMediaCommand 回到播放器。
if (IS_ANDROID) {
  window.__androidMediaCommand = action => {
    if (action === 'play' || action === 'pause' || action === 'play-pause') {
      const wantPlay = action === 'play' || (action === 'play-pause' && !isPlaying.value)
      if (wantPlay !== isPlaying.value) togglePlay()
    } else if (action === 'next') {
      skip(1)
    } else if (action === 'prev') {
      skip(-1)
    }
  }
  watch(
    isPlaying,
    value => {
      window.AndroidPlayback?.setPlaying?.(value, Math.round((currentTime.value || 0) * 1000))
    },
    { immediate: true },
  )
  watch(
    () =>
      [
        displayTrack.value?.id,
        displayTrack.value?.name,
        displayTrack.value?.singer,
        Math.round(duration.value || 0),
      ].join('|'),
    () => {
      const track = displayTrack.value
      window.AndroidPlayback?.setMetadata?.(
        String(track?.name || 'Any Music'),
        String(track?.singer || ''),
        String(track?.album || ''),
        Math.round((duration.value || 0) * 1000),
      )
    },
    { immediate: true },
  )
}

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

// 下载完成的任务：在系统文件管理器中定位文件
function revealDownload(item) {
  if (item.status !== 'done' || !item.path) return
  invoke('reveal_path', { path: item.path }).catch(e => {
    error.value = '打开文件位置失败：' + friendlyError(e)
  })
}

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
  platformLabel,
  search,
  gotoPage,
  resetToHome,
} = useSearch({

  keyword,
  error,
  activeNav,
  hotWords,
  addSearchHistory,
  loadHotWords,
  loadGuessCovers,
})

// 搜索联想：只用本地已有的热门词、历史搜索和当前结果歌名，不额外发请求
const suggestOpen = ref(false)
const suggestActive = ref(-1)
const SUGGEST_LIMIT = 8
const searchSuggestions = computed(() => {
  const query = normalizeMatchText(keyword.value)
  if (!query) return []
  // 歌名和歌手都进候选：本地优先，内置常见库兜底，支持拼音首字母/全拼联想
  const pool = [
    ...hotWords.value,
    ...searchHistory.value,
    ...tracks.value.flatMap(track => [track?.name, ...splitSingers(track?.singer || '')]),
    ...COMMON_SUGGESTIONS,
  ]
  const seen = new Set()
  const matches = []
  let exact = false
  for (const item of pool) {
    const text = String(item || '').trim()
    // 只联想主歌名：去掉 (Live)、(伴奏)、cover 等版本后缀，
    // 否则输入完整歌名后会出现整屏同歌不同版本
    const base = cleanMatchName(text) || text
    const key = normalizeMatchText(base)
    if (!key) continue
    if (key === query) {
      exact = true
      continue
    }
    if (seen.has(key)) continue
    const score = searchSuggestionScore(base, query)
    if (!Number.isFinite(score)) continue
    seen.add(key)
    matches.push({ text: base, score })
  }
  // 已经输入完整歌名，不再列同名版本，直接让用户搜索
  if (exact) return []
  // 稳定排序：同分时保留本地、热门、历史的原有先后
  matches.sort((a, b) => a.score - b.score)
  return matches.slice(0, SUGGEST_LIMIT).map(item => item.text)
})
function closeSuggest() {
  suggestActive.value = -1
  suggestOpen.value = false
}
function onSearchFocus() {
  suggestActive.value = -1
  suggestOpen.value = searchSuggestions.value.length > 0
}
function onSearchInput(event) {
  suggestActive.value = -1
  // 输入法正在组合拼音时不展开，避免和系统候选窗抢焦点；上屏后再展示
  suggestOpen.value = !event?.isComposing && Boolean(keyword.value.trim())
}
function onSearchKeydown(event) {
  // 输入法组合期间的方向键/回车归输入法处理，不能拦截
  if (event.isComposing || event.keyCode === 229) return
  const list = searchSuggestions.value
  if (!suggestOpen.value || !list.length) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    suggestActive.value = (suggestActive.value + 1) % list.length
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    suggestActive.value = (suggestActive.value - 1 + list.length) % list.length
  } else if (event.key === 'Escape') {
    closeSuggest()
  } else if (event.key === 'Enter' && suggestActive.value >= 0) {
    event.preventDefault()
    pickSuggestion(list[suggestActive.value])
  }
}
function pickSuggestion(word) {
  closeSuggest()
  keyword.value = word
  void search()
  searchInput.value?.blur()
}

// 当前播放展示（封面、来源、歌词、进度、播放模式）独立成 composable
const {
  currentCover,
  currentFallbackInfo,
  currentSourceLabel,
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

// 全屏歌词页评论：打开时才请求，切歌自动关闭面板
const {
  open: commentOpen,
  loading: commentLoading,
  error: commentError,
  total: commentTotal,
  hot: commentHot,
  latest: commentLatest,
  more: commentMore,
  openFor: openComments,
  prefetch: prefetchComments,
  close: closeComments,
  loadMore: loadMoreComments,
  reset: resetComments,
} = useComments()

function toggleComments() {
  if (commentOpen.value) {
    closeComments()
    return
  }
  // 评论抽屉和播放队列都在右侧，同时只开一个
  queueOpen.value = false
  openComments(displayTrack.value)
}

function toggleQueue() {
  queueOpen.value = !queueOpen.value
  if (queueOpen.value) closeComments()
  closeCtxMenu()
}

// 播放条封面：进入或退出全屏歌词
function toggleLyricFull() {
  if (lyricFull.value) {
    lyricFull.value = false
    return
  }
  lyricFull.value = true
  queueOpen.value = false
}

// 评论数展示：过万折算，避免长数字撑开标题
function formatCount(value) {
  const count = Number(value) || 0
  if (count >= 100000000) return `${(count / 100000000).toFixed(1).replace(/\.0$/, '')}亿`
  if (count >= 10000) return `${(count / 10000).toFixed(1).replace(/\.0$/, '')}万`
  return String(count)
}

// 切歌时关闭评论面板并清空上一首的数据，避免评论数串到新歌上
watch(() => displayTrack.value?.id, () => {
  if (commentOpen.value) closeComments()
  resetComments()
})

// 切换页面时收起评论抽屉，避免面板停留在其他页面上
watch(activeNav, (nav) => {
  if (commentOpen.value) closeComments()
  // 运行期音源报错不会主动弹提示，进设置页时补一次，便于排查脚本问题
  if (nav === 'setting') void refreshSourceError()
})

// 进入全屏歌词时预取评论数，供封面下方的入口展示
watch([() => lyricFull.value, () => displayTrack.value?.id], ([full]) => {
  if (full && displayTrack.value) prefetchComments(displayTrack.value)
})

// 点击歌手名按歌手搜索：多歌手取第一位，空名或“未知歌手”不处理
function searchSinger(track) {
  // 多歌手用 & / 、 等连接时取第一位，避免整串搜不到
  const singer = splitSingers(track?.singer)[0] || ''
  if (!singer || singer === '未知歌手') return
  queueOpen.value = false
  keyword.value = singer
  void search()
}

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
    () => Boolean(extras.value[resolvedKey(displayTrack.value)]),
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
      if (extras.value[resolvedKey(track)]) bgColor.value = DEFAULT_BG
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

// 歌曲右键菜单：下一首播放 / 喜欢 / 下载
const ctxMenu = ref(null)
const ctxMenuEl = ref(null)
// 队列项右键菜单（只提供“从队列移除”）
const queueCtx = ref(null)
const queueCtxEl = ref(null)


function openCtxMenu(event, track) {
  event.preventDefault()
  event.stopPropagation()
  // Android 极简版不提供右键菜单（触屏单击即播放）
  if (IS_ANDROID) return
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
function ctxRemoveLocal() {
  const track = ctxMenu.value?.track
  closeCtxMenu()
  if (track) removeLocalTrack(track)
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

// 音源沙箱：先监听 Rust 下发的脚本，再启动 Worker，
// 否则 Worker 就绪后立刻要执行的音源脚本可能在监听建立前丢掉
let sourceSandbox = null
let unlistenSourceEval = null
async function startSourceSandbox() {
  // 原生返回键先问页面要不要消费（见 MainActivity 的返回键回调）
  if (IS_ANDROID) window.__androidBack = handleAndroidBack
  try {
    unlistenSourceEval = await listen('source://eval', event => {
      sourceSandbox?.eval(String(event.payload ?? ''))
    })
    sourceSandbox = createSourceSandbox()
  } catch (e) {
    sourceResult.value = '音源沙箱启动失败：' + friendlyError(e)
  }
}

// 重建 Worker：脚本死循环或内存爆掉后旧 Worker 不再响应，
// 只有换一个执行环境才能恢复；切换/重新启用音源时调用
async function restartSourceSandbox() {
  // 先让 Rust 把沙箱标记为未就绪，之后的 set_api 会等新 Worker 的 lx_ready 再执行
  try {
    await invoke('lx_sandbox_restarting')
  } catch (_) {}
  sourceSandbox?.dispose()
  sourceSandbox = createSourceSandbox()
}

// Android 返回键：先关最上层的界面，都没有才让原生退出应用，
// 否则从设置页按返回会直接把 App 关掉
function handleAndroidBack() {
  if (updateAlert.value) {
    updateAlert.value = null
    return true
  }
  if (syncModalOpen.value) {
    syncModalOpen.value = false
    return true
  }
  if (commentOpen.value) {
    closeComments()
    return true
  }
  if (lyricFull.value) {
    lyricFull.value = false
    return true
  }
  if (queueOpen.value) {
    queueOpen.value = false
    return true
  }
  if (activeNav.value !== 'search' || searched.value) {
    goHome()
    return true
  }
  return false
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
  if (unlistenSourceEval) unlistenSourceEval()
  delete window.__androidBack
  delete window.__androidMediaCommand
  window.AndroidPlayback?.setPlaying?.(false, 0)
  sourceSandbox?.dispose()
  sourceSandbox = null
})

onMounted(async () => {
  // 音源沙箱必须先于音源恢复启动，否则恢复的脚本没有执行环境
  await startSourceSandbox()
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
    await loadSources()
    // 音源可能在界面就绪前就发出了更新提示，启动后补取一次
    const pendingAlert = await invoke('get_update_alert').catch(() => null)
    if (pendingAlert) showSourceUpdateAlert(pendingAlert)
    // 静默检查在线音源更新，结果只显示为列表里的“可更新”标识
    setTimeout(() => { void checkSourceUpdates() }, 4000)
  } catch (e) {
    sourceResult.value = '恢复音源失败：' + friendlyError(e)
  }
})

</script>

<template>
  <div class="app" :class="{ 'nav-open': navOpen, 'is-android': IS_ANDROID }" :style="{ '--bg-color': bgColor, '--bg-rgb': bgRgb }" @click="queueOpen = false; closeComments()">
    <!-- 侧栏 / 播放条图标（自绘 SVG sprite） -->
    <svg class="svg-sprite" aria-hidden="true" focusable="false">
      <defs>
        <g id="icon-note" fill="currentColor">
          <path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z" />
        </g>
        <g id="icon-home" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M16 8l-2.2 5.8L8 16l2.2-5.8z" />
        </g>
        <g id="icon-heart" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
        </g>
        <g id="icon-clock" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3.5 2" />
        </g>
        <g id="icon-folder" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        </g>
        <g id="icon-download" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="M7 10l5 5 5-5" />
          <path d="M12 15V3" />
        </g>
        <g id="icon-setting" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.09a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.09a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.09a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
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
        <g id="icon-heart-solid" fill="currentColor" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" />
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
        <g id="icon-menu" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round">
          <path d="M4 7h16M4 12h16M4 17h16" />
        </g>
        <g id="icon-comment" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 11.5a8.4 8.4 0 0 1-8.5 8.4 9.4 9.4 0 0 1-3.4-.6L4 21l1.7-4.3a8.2 8.2 0 0 1-1.2-4.3 8.4 8.4 0 0 1 8.5-8.4 8.4 8.4 0 0 1 8 7.5z" />
          <circle cx="8.6" cy="11.5" r="1.05" fill="currentColor" stroke="none" />
          <circle cx="12" cy="11.5" r="1.05" fill="currentColor" stroke="none" />
          <circle cx="15.4" cy="11.5" r="1.05" fill="currentColor" stroke="none" />
        </g>
      </defs>
    </svg>

    <div v-if="navOpen && !IS_ANDROID" class="nav-backdrop" @click="navOpen = false"></div>

    <aside v-if="!IS_ANDROID" class="aside" @click="lyricFull = false">
      <button type="button" class="brand" @click="openSearch">
        <svg class="icon brand-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-note" /></svg>
        <span class="brand-text">Any Music</span>
      </button>
      <nav class="nav" role="toolbar" aria-label="主导航" @click="navOpen = false">
        <button type="button" class="nav-item" :class="{ active: activeNav === 'search' }" @click="openSearch">
          <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-home" /></svg>
          发现音乐
        </button>
        <button type="button" class="nav-item" :class="{ active: activeNav === 'favorite' && listTab === 'love' }" @click="openList('love')">
          <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-heart" /></svg>
          我喜欢的音乐
        </button>
        <button type="button" class="nav-item" :class="{ active: activeNav === 'favorite' && listTab === 'temp' }" @click="openList('temp')">
          <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-clock" /></svg>
          最近播放
        </button>
        <button v-if="settings.showLocal" type="button" class="nav-item" :class="{ active: activeNav === 'favorite' && listTab === 'local' }" @click="openList('local')">
          <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-folder" /></svg>
          本地音乐
        </button>
        <button v-if="settings.showDownloads" type="button" class="nav-item" :class="{ active: activeNav === 'favorite' && listTab === 'downloads' }" @click="openList('downloads')">
          <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-download" /></svg>
          下载管理
        </button>
      </nav>
    </aside>

    <div class="workspace">
      <header class="toolbar" data-tauri-drag-region>
        <button
          v-if="!IS_ANDROID"
          type="button"
          class="nav-toggle"
          aria-label="打开导航"
          @click.stop="navOpen = !navOpen"
        >
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-menu" /></svg>
        </button>
        <button
          v-else
          type="button"
          class="nav-home"
          aria-label="回到发现音乐"
          @click.stop="goHome()"
        >
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-home" /></svg>
        </button>
        <form class="search" @submit.prevent="search">
          <div class="search-box">
            <input
              ref="searchInput"
              v-model="keyword"
              type="search"
              placeholder="搜索歌曲、歌手，例如：周杰伦"
              aria-label="搜索歌曲"
              @focus="onSearchFocus"
              @input="onSearchInput"
              @blur="closeSuggest"
              @keydown="onSearchKeydown"
            />
            <ul v-if="suggestOpen && searchSuggestions.length" class="search-suggest">
              <li
                v-for="(word, index) in searchSuggestions"
                :key="word"
                :class="{ active: index === suggestActive }"
                @mousedown.prevent="pickSuggestion(word)"
                @mouseenter="suggestActive = index"
              >{{ word }}</li>
            </ul>
          </div>
          <button type="submit" :disabled="loading || !keyword.trim()">{{ loading ? '搜索中…' : '搜索' }}</button>
        </form>
        <button
          type="button"
          class="toolbar-icon"
          aria-label="设置"
          @click="activeNav = 'setting'"
        >
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-setting" /></svg>
        </button>
      </header>

      <main class="content" :class="{ 'content-fixed': activeNav === 'favorite' || (activeNav === 'search' && !searched) }">
        <template v-if="activeNav === 'search'">
          <div v-if="!searched" class="blank-view">
            <div class="guess-title">{{ guessing ? '正在挑选…' : '猜你喜欢' }}</div>
            <button
              class="guess-card"
              :class="{ 'is-active': inGuessQueue }"
              type="button"
              :disabled="guessing"
              :aria-label="inGuessQueue ? '正在播放猜你喜欢' : '播放猜你喜欢'"
              @click="onGuessClick"
            >
              <span class="guess-covers" aria-hidden="true">
                <span v-for="(fallback, index) in FALLBACK_COVERS" :key="index" class="guess-tile">
                  <img class="guess-fallback" :src="fallback" alt="" />
                  <img v-if="guessCovers[index]" :key="guessCovers[index]" :src="guessCovers[index]" alt="" @error="onGuessCoverError" />
                </span>
              </span>
              <span v-if="inGuessQueue" class="guess-playing" aria-label="正在播放">
                <span class="guess-playing-pill">
                  <span class="guess-bars"><i></i><i></i><i></i></span>
                  <span>正在播放</span>
                </span>
              </span>
              <span v-else class="guess-play">
                <svg class="icon" viewBox="0 0 1024 1024" aria-hidden="true"><use href="#icon-play" /></svg>
              </span>
            </button>
            <div v-if="hotWords.length || searchHistory.length" class="blank-scroll">
              <dl v-if="hotWords.length" class="blank-group">
                <dt class="blank-title"><span>热门搜索</span></dt>
                <dd
                  v-for="word in hotWords"
                  :key="'hot-' + word"
                  class="history-chip"
                  @click="pickSearchHistory(word)"
                >{{ word }}</dd>
              </dl>
              <dl v-if="searchHistory.length" class="blank-group">
                <dt class="blank-title">
                  <span>历史搜索</span>
                  <button type="button" class="history-clear" aria-label="清空历史搜索" @click="clearSearchHistory">
                    <svg viewBox="0 0 512 512" aria-hidden="true"><use href="#icon-eraser" /></svg>
                  </button>
                </dt>
                <dd
                  v-for="(word, index) in searchHistory"
                  :key="index + word"
                  class="history-chip"
                  @click="pickSearchHistory(word)"
                >{{ word }}</dd>
              </dl>
            </div>
            <div v-else class="blank-label"><p>输入歌名开始搜索</p></div>
          </div>
          <div v-else-if="!tracks.length && !loading && !error" class="empty">
            <div class="empty-icon">♪</div>
            <h2>没有找到相关歌曲</h2>
            <p>换个关键词试试，或检查音源是否可用。</p>
          </div>
          <div v-else class="song-list">
            <div class="temp-toolbar">
              <span>共 {{ tracks.length }} 首<span v-if="platformLabel" class="search-source">· 结果来自 {{ platformLabel }}</span></span>
              <div class="temp-actions">
                <button type="button" class="lx-btn" @click="play(0, tracks)">播放全部</button>
              </div>
            </div>
            <SongList
              :tracks="tracks"
              :current="current"
              show-source-tag
              singer-link
              @play="playTrack"
              @menu="openCtxMenu"
              @singer="searchSinger"
            />
            <div class="search-pager">
              <div class="pager-actions">
                <button type="button" class="lx-text-btn" :disabled="searchPage === 0 || loadingMore" @click="gotoPage(searchPage - 1)">上一页</button>
                <span class="pager-page">第 {{ searchPage + 1 }} 页</span>
                <button type="button" class="lx-text-btn" :disabled="!hasMore || loadingMore" @click="gotoPage(searchPage + 1)">下一页</button>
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
                    <button type="button" class="lx-text-btn temp-clear" @click="clearTempList">清空记录</button>
                  </div>
                </div>
                <div v-if="!tempList.length" class="empty">
                  <div class="empty-icon">♪</div>
                  <h2>暂无播放记录</h2>
                  <p>播放过的歌曲会记录在这里。</p>
                </div>
                <div v-else class="song-list">
                  <SongList
                    :tracks="tempList"
                    :current="current"
                    singer-link
                    @play="playTrack"
                    @menu="openCtxMenu"
                    @singer="searchSinger"
                  />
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
                  <h2>暂无喜欢的歌曲</h2>
                  <p>在歌曲上右键选择「喜欢」，歌曲会保存在本机。</p>
                </div>
                <div v-else class="song-list">
                  <SongList
                    :tracks="favorites"
                    :current="current"
                    singer-link
                    @play="playTrack"
                    @menu="openCtxMenu"
                    @singer="searchSinger"
                  />
                </div>
              </template>

              <template v-else-if="listTab === 'local'">
                <div class="temp-toolbar local-toolbar">
                  <div v-if="localTracks.length" class="local-tools">
                    <input v-model="localQuery" class="lx-input local-search" type="search" placeholder="搜索歌名、歌手或专辑" />
                    <select v-model="localSort" class="lx-input local-sort" aria-label="本地列表排序">
                      <option value="default">默认顺序</option>
                      <option value="name">按歌名</option>
                      <option value="singer">按歌手</option>
                      <option value="album">按专辑</option>
                      <option value="duration">按时长</option>
                    </select>
                  </div>
                  <span class="local-count">共 {{ localTracks.length }} 首<span v-if="localQuery.trim()" class="search-source">· 匹配 {{ localView.length }} 首</span></span>
                  <span v-if="missingPaths.length" class="local-missing">缺失 {{ missingPaths.length }} 首<button type="button" class="lx-text-btn local-missing-clear" title="只移除列表记录，不删除磁盘文件" @click="removeMissingLocal">移除缺失</button></span>
                  <div class="temp-actions">
                    <button type="button" class="lx-btn" :disabled="!!localImportMode" @click="importLocalMusic">{{ localImportMode === 'file' ? '导入中…' : '导入文件' }}</button>
                    <button type="button" class="lx-btn" :disabled="!!localImportMode" @click="importLocalFolderWithResult">{{ localImportMode === 'folder' ? '导入中…' : '导入文件夹' }}</button>
                    <button v-if="localView.length" type="button" class="lx-btn" @click="play(0, localView)">播放全部</button>
                    <button v-if="localTracks.length" type="button" class="lx-text-btn temp-clear" @click="clearLocalList">清空列表</button>
                  </div>
                </div>
                <p v-if="localResult" class="source-result">{{ localResult }}</p>
                <div v-if="!localTracks.length" class="empty">
                  <div class="empty-icon">♪</div>
                  <h2>暂无本地音乐</h2>
                  <p>点上方「导入文件」选择音频，或「导入文件夹」递归导入整个目录。</p>
                </div>
                <div v-else-if="!localView.length" class="empty">
                  <div class="empty-icon">♪</div>
                  <h2>没有匹配的歌曲</h2>
                  <p>换个关键词试试。</p>
                </div>
                <div v-else class="song-list">
                  <SongList
                    :tracks="localView"
                    :current="current"
                    :missing="localMissingIds"
                    @play="playTrack"
                    @menu="openCtxMenu"
                  />
                </div>
              </template>
              <template v-else-if="listTab === 'downloads'">
                <div v-if="downloads.length" class="temp-toolbar">
                  <span>共 {{ downloads.length }} 个任务</span>
                  <button type="button" class="lx-text-btn temp-clear" @click="clearDownloads">清空记录</button>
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
                      <span class="download-text" :class="{ error: item.status === 'error' }">{{ downloadStatusText(item) }}</span>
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
                      @click.stop="cancelDownload(item)"
                      @dblclick.stop
                    >取消</button>
                    <button
                      v-if="item.status === 'done' && item.path"
                      class="download-reveal"
                      type="button"
                      aria-label="打开文件位置"
                      @click.stop="revealDownload(item)"
                      @dblclick.stop
                    >
                      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-folder" /></svg>
                    </button>
                    <button
                      class="download-remove"
                      type="button"
                      aria-label="移除记录"
                      @click.stop="removeDownload(item)"
                      @dblclick.stop
                    >
                      <svg class="icon" viewBox="0 0 212.982 212.982" aria-hidden="true"><use href="#icon-delete" /></svg>
                    </button>
                  </li>
                </ul>
              </template>
            </section>
          </div>
        </template>

        <SettingPage
          v-else
          :app-version="appVersion"
          :source="sourceView"
          :source-actions="sourceActions"
          :settings="settings"
          :sync-status="syncStatus"
          :syncing="syncing"
          :update-setting="updateSetting"
          :sync-config-ready="syncConfigReady"
          :sync-url="syncUrl"
          :backup-to-cloud="backupToCloud"
          :restore-from-cloud="restoreFromCloud"
          :open-sync-modal="openSyncModal"
        />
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
            @click="toggleLyricFull()"
            @error="onCoverError(displayTrack, currentCover)"
          />
          <div v-else class="cover cover-btn placeholder" @click="toggleLyricFull()">♪</div>
          <div class="playing-info">
            <div class="song-line">
            <span class="song-name">{{ displayTrack.name }}</span>
            <span v-if="displayTrack.singer" class="song-artist">{{ displayTrack.singer }}</span>
            <span
              v-if="currentFallbackInfo"
              class="source-hint"
            >B站</span>
            <span
              v-else-if="currentSourceLabel"
              class="source-hint"
            >{{ currentSourceLabel }}</span>
          </div>
            <div v-if="resolvingTrack" class="bar-lyric resolving">正在解析播放地址…</div>
            <div v-else-if="currentLyricLine" class="bar-lyric">{{ currentLyricLine.text }}</div>
          </div>
        </div>
        <div v-if="!IS_ANDROID" class="bar-actions">
          <button
            type="button"
            class="bar-btn fav"
            :class="{ active: isFavorite(displayTrack) }"
            :aria-label="isFavorite(displayTrack) ? '取消喜欢' : '喜欢'"
            @click="toggleFavorite(displayTrack)"
          >
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="isFavorite(displayTrack) ? '#icon-heart-solid' : '#icon-heart'" /></svg>
          </button>
          <button
            type="button"
            class="bar-btn comment"
            :class="{ active: commentOpen }"
            aria-label="评论"
            @click.stop="toggleComments(); closeCtxMenu()"
          >
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-comment" /></svg>
          </button>
          <button type="button" class="bar-btn" :aria-label="`播放模式：${playModeInfo.label}`" @click.stop="cyclePlayMode(); closeCtxMenu()">
            <svg class="icon" :viewBox="playModeInfo.box" aria-hidden="true"><use :href="playModeInfo.icon" /></svg>
          </button>
          <button
            type="button"
            class="bar-btn"
            :class="{ active: queueOpen }"
            aria-label="播放队列"
            @click.stop="toggleQueue()"
          >
            <svg class="icon" viewBox="2 4 20 16" aria-hidden="true"><use href="#icon-queue" /></svg>
          </button>
          <div class="volume">
            <button
              type="button"
              class="bar-btn"
              :aria-label="settings.muted ? '取消静音' : '静音'"
              @click.stop="toggleMute"
            >
              <svg class="icon" viewBox="2.5 2.5 19 19" aria-hidden="true"><use :href="settings.muted || settings.volume === 0 ? '#icon-volume-mute' : '#icon-volume'" /></svg>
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
          </button>
          <button class="main-control" type="button" :aria-label="isPlaying ? '暂停' : '播放'" @click="togglePlay">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="isPlaying ? '#icon-pause-line' : '#icon-play-line'" /></svg>
          </button>
          <button type="button" aria-label="下一首" @click="skip(1)">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-next-line" /></svg>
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
            <button v-if="playingList.length" type="button" class="lx-text-btn" @click="clearQueue">清空队列</button>
            <button type="button" class="queue-close" aria-label="收起播放队列" @click="queueOpen = false">×</button>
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

    <div v-if="lyricFull && displayTrack" class="lyric-stage" data-tauri-drag-region>
      <div class="lyric-stage-top">
        <button type="button" class="lyric-stage-collapse" aria-label="收起歌词" @click="lyricFull = false">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </div>
      <div class="lyric-stage-main">
        <div class="disc" :class="{ spinning: isPlaying }">
          <img
            v-if="currentCover"
            class="disc-cover"
            :src="currentCover"
            alt=""
            referrerpolicy="no-referrer"
            @error="onCoverError(displayTrack, currentCover)"
          />
          <div v-else class="disc-cover placeholder">♪</div>
        </div>
        <div class="lyric-stage-title">{{ displayTrack?.name }}</div>
        <div v-if="displayTrack?.singer" class="lyric-stage-artist">{{ displayTrack?.singer }}</div>
        <button v-if="displayTrack && !IS_ANDROID" type="button" class="comment-entry" @click.stop="openComments(displayTrack)">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-comment" /></svg>
          <span>评论</span>
          <span v-if="commentTotal">{{ formatCount(commentTotal) }}</span>
        </button>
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
        <div v-else class="lyric-stage-line lyric-stage-empty">暂无歌词</div>
      </div>
    </div>

    <Transition name="comment-drawer">
      <aside v-if="commentOpen" class="comment-panel" @click.stop>
        <header class="comment-head">
          <strong>评论</strong>
          <span v-if="commentTotal" class="comment-total">{{ formatCount(commentTotal) }}</span>
          <button type="button" class="comment-close" aria-label="收起评论" @click="closeComments">
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </header>
        <div class="comment-body">
          <p v-if="commentLoading && !commentHot.length && !commentLatest.length" class="comment-tip">评论加载中…</p>
          <p v-else-if="commentError && !commentHot.length && !commentLatest.length" class="comment-tip">{{ commentError }}</p>
          <template v-else-if="commentHot.length || commentLatest.length">
            <template v-if="commentHot.length">
              <p class="comment-section">热门评论</p>
              <article v-for="item in commentHot" :key="`hot-${item.id}`" class="comment-item">
                <img v-if="item.avatar" class="comment-avatar" :src="item.avatar" alt="" loading="lazy" referrerpolicy="no-referrer" />
                <div class="comment-main">
                  <div class="comment-meta">
                    <span class="comment-name">{{ item.nickname }}</span>
                    <span v-if="item.location" class="comment-location">{{ item.location }}</span>
                    <span v-if="item.liked" class="comment-like">♥ {{ formatCount(item.liked) }}</span>
                  </div>
                  <p class="comment-text">{{ item.content }}</p>
                </div>
              </article>
            </template>
            <template v-if="commentLatest.length">
              <p class="comment-section">最新评论</p>
              <article v-for="item in commentLatest" :key="`latest-${item.id}`" class="comment-item">
                <img v-if="item.avatar" class="comment-avatar" :src="item.avatar" alt="" loading="lazy" referrerpolicy="no-referrer" />
                <div class="comment-main">
                  <div class="comment-meta">
                    <span class="comment-name">{{ item.nickname }}</span>
                    <span v-if="item.location" class="comment-location">{{ item.location }}</span>
                    <span v-if="item.liked" class="comment-like">♥ {{ formatCount(item.liked) }}</span>
                  </div>
                  <p class="comment-text">{{ item.content }}</p>
                </div>
              </article>
            </template>
            <button v-if="commentMore" type="button" class="lx-btn comment-more" :disabled="commentLoading" @click="loadMoreComments(displayTrack)">
              {{ commentLoading ? '加载中…' : '加载更多' }}
            </button>
          </template>
          <p v-else class="comment-tip">暂无评论</p>
        </div>
      </aside>
    </Transition>

    <p v-if="error" class="error-toast" @click="error = ''">{{ displayError }}</p>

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
        <p class="hint">备份喜欢的音乐、设置、历史搜索、最近播放和上次播放；不含下载记录、本地音乐和音源脚本。</p>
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
      <button type="button" @click="ctxToggleFavorite">{{ isFavorite(ctxMenu.track) ? '取消喜欢' : '喜欢' }}</button>
      <button v-if="ctxMenu.track.source === 'local'" type="button" @click="ctxRemoveLocal">从本地列表移除</button>
      <button
        v-if="!IS_ANDROID && downloadStateOf(ctxMenu.track) !== 'hidden'"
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
