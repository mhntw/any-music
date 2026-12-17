<script setup>
import { computed, reactive, ref, onMounted, onBeforeUnmount, watch, nextTick } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWindow } from '@tauri-apps/api/window'
import Sortable from 'sortablejs'
import { intervalSeconds, pickFallbackTrack, splitSingers } from './match'
import { friendlyError, resolvedKey, saveJson } from './utils'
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
import PlayerBar from './PlayerBar.vue'
import SideBar from './SideBar.vue'
import TopBar from './TopBar.vue'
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

// 内置常见歌曲/歌手库的联想数据在 TopBar 里维护，这里只保留公共状态

const keyword = ref('')
// 顶栏组件实例：回到搜索页时用它聚焦输入框
const topBarRef = ref(null)
// 关键词以 ref 形式整体传给顶栏，父组件不读取它的值，输入时不会触发整页重新渲染
const searchState = { keyword }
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
  checkingSourceId,
  activeId,
  onlineUrl,
  importingOnline,
  pendingRemoveId,
  editingId,
  editingUrl,
  savingSourceUrl,
  sourceStatusLabel,
  refreshSourceError,
  loadSources,
  toggleApi,
  importOnline,
  startEditSource,
  setEditingUrl,
  cancelEditSource,
  saveSourceUrl,
  checkSourceUpdates,
  checkSourceUpdateOne,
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
  editingId,
  editingUrl,
  savingUrl: savingSourceUrl,
  statusLabel: sourceStatusLabel,
  updates: sourceUpdates,
  updatingId: updatingSourceId,
  checkingUpdates: checkingSourceUpdates,
  checkingId: checkingSourceId,
  onlineUrl,
  importing: importingOnline,
  result: sourceResult,
})
const sourceActions = {
  toggle: toggleApi,
  remove: requestRemoveApi,
  importSource: importOnline,
  applyUpdate: applySourceUpdate,
  checkOne: checkSourceUpdateOne,
  startEdit: startEditSource,
  cancelEdit: cancelEditSource,
  saveSourceUrl,
  setEditingUrl: value => {
    setEditingUrl(value)
  },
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
})

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY)
    if (raw) Object.assign(settings.value, JSON.parse(raw))
  } catch (_) {}
  // 旧版本保存过固定为 20 的搜索数量配置，不再保留
  delete settings.value.searchLimit
  // 本地音乐/下载管理入口已改为始终显示，清理旧开关字段
  delete settings.value.showLocal
  delete settings.value.showDownloads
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
  error.value = '本地数据保存失败：存储空间可能已满，请清理下载记录、搜索历史或播放记录'
}
// 音量调节：滑杆、静音按钮和 ↑/↓ 共用，调到非零时自动取消静音
function setVolume(value) {
  const next = Math.min(1, Math.max(0, value))
  updateSetting('volume', next)
  if (next > 0 && settings.value.muted) updateSetting('muted', false)
}
function onVolumeInput(value) {
  // 底栏音量滑块是 0~100 的整数，设置里存的是 0~1
  setVolume(Number(value) / 100)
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
// Android 版不提供本地音乐与下载管理，恢复到这两个标签时回落到最近播放
if (IS_ANDROID && (listTab.value === 'local' || listTab.value === 'downloads')) {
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
  nextTick(() => topBarRef.value?.focus())
}

// 点搜索框就进搜索主页：热门搜索和搜索历史都在那一页，不用先打字。
// 只切换导航，不清空已有内容，避免用户点一下就把上次的搜索丢掉。
function onSearchFocus() {
  if (activeNav.value !== 'search') activeNav.value = 'search'
}

// Android 极简版没有侧栏，顶栏按钮回到搜索主页（不主动弹出键盘）
function goHome() {
  activeNav.value = 'search'
  resetToHome()
}

// 设置页没有对应的侧栏入口，进入时记住来源页，返回时回到原处
let settingsBack = 'search'
function openSettings() {
  if (activeNav.value !== 'setting') settingsBack = activeNav.value
  activeNav.value = 'setting'
}
function closeSettings() {
  activeNav.value = settingsBack || 'search'
}

// 侧栏的四个列表入口：统一切到“我的列表”页并选中对应 tab
function openList(tab) {
  listTab.value = tab
  activeNav.value = 'favorite'
  try {
    localStorage.setItem(LIST_TAB_KEY, tab)
  } catch (_) {}
}

// 云同步（WebDAV，坚果云等）：只备份界面数据，不含下载记录、本地音乐路径和第三方音源脚本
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
      throw new Error('不是 Some Music 的备份文件')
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
    sorted.sort((a, b) => {
      const left = intervalSeconds(a.interval)
      const right = intervalSeconds(b.interval)
      // 未知时长排到最后，不要因为 0 秒排在最前面
      if (!left && !right) return 0
      if (!left) return 1
      if (!right) return -1
      return left - right
    })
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
  if (summary.truncated) parts.push('文件较多，仅导入前 5000 首')
  if (summary.saved === false) parts.push('曲库过大，未能保存，重启后会丢失')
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
  // 设置页按 Esc 退回上一页；正在输入（如修改音源地址）时交给输入框自己处理
  if (activeNav.value === 'setting') {
    const target = event.target
    const editing = target instanceof Element && target.closest('input, textarea, [contenteditable="true"]')
    if (!editing) closeSettings()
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
  if (syncModalOpen.value) return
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
  window.addEventListener('resize', updateQueuePanelLayout)
  window.addEventListener('blur', closeCtxMenu)
  window.addEventListener('scroll', closeCtxMenu, true)
  window.addEventListener('unhandledrejection', onUnhandledRejection)
  window.addEventListener('error', onWindowError)
  window.addEventListener('storage-write-failed', onStorageWriteFailed)
  getCurrentWindow().setTheme('dark').catch(() => {})
  listen('download-progress', event => {
    onDownloadProgress(event.payload || {})
  }).then(fn => { unlistenDownload = fn }).catch(() => {})
})

let unlistenDownload = null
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
bindDialog(syncDialogRef, syncModalOpen)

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
  seekToValue,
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
  onSkip: (track, seconds) => noteGuessSkip(track, seconds),
  onComplete: track => noteGuessLike(track),
  onQueueEnd: () => fillGuessQueue(),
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
        String(track?.name || 'Some Music'),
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

// 私人FM（推荐队列、封面拼贴）独立成 composable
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
  noteGuessSkip,
  noteGuessLike,
  fillGuessQueue,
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
  playingList,
  currentIndex,
})

// 队列增删/排序会生成新数组；原队列是私人FM时把标记换到新数组上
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

// 侧栏点击：退出全屏歌词，窄屏下同时收起抽屉
function onSidebarDismiss() {
  lyricFull.value = false
  navOpen.value = false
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

// 播放进度、时长这类高频值以 ref 对象整体传给底栏：
// 父组件只传引用、不读取具体数值，播放时就不会因为 timeupdate 触发整页重渲染
const playerTime = { currentTime, duration, progressPercent }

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
// 空白态私人FM的预生成延时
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
// 私人FM 没有可管理的队列：只展示当前播放的歌曲，后续由算法实时补充
const queueHasList = computed(() => playingList.value.length > 0 && !inGuessQueue.value)

// 面板左边缘贴专辑列左边界，整列被盖住，不会露出半截专辑名。
// top 与头部高度直接量列表表头：列宽是百分比，只有实测才能保证两栏逐行对齐
const queuePanelStyle = ref({})
// 收藏页的列表不在 .content 下，页面上也可能同时存在多个隐藏列表，
// 所以不限定容器，只量当前可见的那一个
function firstVisible(selector) {
  return [...document.querySelectorAll(selector)].find(el => el.getClientRects().length > 0) || null
}
function updateQueuePanelLayout() {
  const style = {}
  const head = firstVisible('.result-head')
  if (head) {
    const rect = head.getBoundingClientRect()
    style.top = `${Math.round(rect.top)}px`
    style['--queue-head-h'] = `${rect.height}px`
  }
  const row = firstVisible('.results .track')
  if (row) style['--queue-row-h'] = `${row.getBoundingClientRect().height}px`
  const album = firstVisible('.col-album')
  const albumRect = album?.getBoundingClientRect()
  if (albumRect && albumRect.width > 0 && albumRect.left > 0) {
    const width = Math.round(window.innerWidth - albumRect.left)
    const max = Math.round(window.innerWidth - 56)
    style.width = `${Math.min(Math.max(width, 240), max)}px`
  }
  queuePanelStyle.value = style
}

watch(queueOpen, open => {
  if (open) updateQueuePanelLayout()
})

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
  // 长队列打开时直接定位到正在播放的那首，不用自己往下找
  queueListEl.value.querySelector('.queue-item.active')?.scrollIntoView({ block: 'center' })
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
  window.removeEventListener('resize', updateQueuePanelLayout)
  window.removeEventListener('blur', closeCtxMenu)
  window.removeEventListener('scroll', closeCtxMenu, true)
  window.removeEventListener('unhandledrejection', onUnhandledRejection)
  window.removeEventListener('error', onWindowError)
  window.removeEventListener('storage-write-failed', onStorageWriteFailed)
  if (unlistenDownload) unlistenDownload()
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
  // 预热 B站会话，避免首次兜底时额外等待 Cookie 与密钥初始化
  void invoke('warm_bili').catch(() => {})
  // 空白态提前生成私人FM队列，点击播放时省去挑选等待
  guessPrefetchTimer = setTimeout(() => {
    if (activeNav.value === 'search' && !searched.value) prefetchGuessQueue()
  }, 1500)
  try {
    await loadSources()
    // 静默检查在线音源更新，结果只显示为列表里的“可更新”标识
    setTimeout(() => { void checkSourceUpdates() }, 4000)
  } catch (e) {
    sourceResult.value = '恢复音源失败：' + friendlyError(e)
  }
})

</script>

<template>
  <div class="app" :class="{ 'nav-open': navOpen, 'is-android': IS_ANDROID }" :style="{ '--bg-color': bgColor, '--bg-rgb': bgRgb }" @click="queueOpen = false; closeComments()">
    <!-- 侧栏 / 播放条图标 sprite；音量、播放模式、队列取自 Lucide（ISC 许可，lucide.dev） -->
    <svg class="svg-sprite" aria-hidden="true" focusable="false">
      <defs>
        <g id="icon-home" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
          <path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
        </g>
        <g id="icon-arrow-left" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="m12 19-7-7 7-7" />
          <path d="M19 12H5" />
        </g>
        <g id="icon-compass" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="m16.24 7.76-1.804 5.411a2 2 0 0 1-1.265 1.265L7.76 16.24l1.804-5.411a2 2 0 0 1 1.265-1.265z" />
        </g>
        <g id="icon-heart" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5" />
        </g>
        <g id="icon-clock" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <circle cx="12" cy="12" r="10" />
          <path d="M12 6v6l4 2" />
        </g>
        <g id="icon-folder" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        </g>
        <g id="icon-download" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 15V3" />
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="m7 10 5 5 5-5" />
        </g>
        <g id="icon-setting" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M9.671 4.136a2.34 2.34 0 0 1 4.659 0 2.34 2.34 0 0 0 3.319 1.915 2.34 2.34 0 0 1 2.33 4.033 2.34 2.34 0 0 0 0 3.831 2.34 2.34 0 0 1-2.33 4.033 2.34 2.34 0 0 0-3.319 1.915 2.34 2.34 0 0 1-4.659 0 2.34 2.34 0 0 0-3.32-1.915 2.34 2.34 0 0 1-2.33-4.033 2.34 2.34 0 0 0 0-3.831A2.34 2.34 0 0 1 6.35 6.051a2.34 2.34 0 0 0 3.319-1.915" />
          <circle cx="12" cy="12" r="3" />
        </g>
        <g id="icon-volume" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z" />
          <path d="M16 9a5 5 0 0 1 0 6" />
          <path d="M19.364 18.364a9 9 0 0 0 0-12.728" />
        </g>
        <g id="icon-volume-mute" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M11 4.702a.7.7 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.7.7 0 0 0 11 19.298z" />
          <path d="m16.5 14.5 5-5" />
          <path d="m16.5 9.5 5 5" />
        </g>
        <g id="icon-play" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round">
          <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
        </g>
        <!-- 底栏控制键：纯线性描边风格 -->
        <g id="icon-prev-line" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M17.971 4.285A2 2 0 0 1 21 6v12a2 2 0 0 1-3.029 1.715l-9.997-5.998a2 2 0 0 1-.003-3.432z" />
          <path d="M3 20V4" />
        </g>
        <g id="icon-play-line" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z" />
        </g>
        <g id="icon-pause-line" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <rect x="14" y="3" width="5" height="18" rx="1" />
          <rect x="5" y="3" width="5" height="18" rx="1" />
        </g>
        <g id="icon-next-line" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 4v16" />
          <path d="M6.029 4.285A2 2 0 0 0 3 6v12a2 2 0 0 0 3.029 1.715l9.997-5.998a2 2 0 0 0 .003-3.432z" />
        </g>
        <g id="icon-heart-solid" fill="currentColor" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5" />
        </g>
        <g id="icon-check-true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M20 6 9 17l-5-5" />
        </g>
        <g id="icon-delete" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M10 11v6" />
          <path d="M14 11v6" />
          <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
          <path d="M3 6h18" />
          <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
        </g>
        <g id="icon-eraser" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 21H8a2 2 0 0 1-1.42-.587l-3.994-3.999a2 2 0 0 1 0-2.828l10-10a2 2 0 0 1 2.829 0l5.999 6a2 2 0 0 1 0 2.828L12.834 21" />
          <path d="m5.082 11.09 8.828 8.828" />
        </g>
        <g id="icon-list-order" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M21 5H3" />
          <path d="M10 12H3" />
          <path d="M10 19H3" />
          <path d="M15 12.003a1 1 0 0 1 1.517-.859l4.997 2.997a1 1 0 0 1 0 1.718l-4.997 2.997a1 1 0 0 1-1.517-.86z" />
        </g>
        <g id="icon-single-loop" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="m17 2 4 4-4 4" />
          <path d="M3 11v-1a4 4 0 0 1 4-4h14" />
          <path d="m7 22-4-4 4-4" />
          <path d="M21 13v1a4 4 0 0 1-4 4H3" />
          <path d="M11 10h1v4" />
        </g>
        <g id="icon-queue" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <rect width="18" height="18" x="3" y="3" rx="2" />
          <path d="M15 3v18" />
        </g>
        <g id="icon-menu" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 5h16" />
          <path d="M4 12h16" />
          <path d="M4 19h16" />
        </g>
        <g id="icon-comment" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092 10 10 0 1 0-4.777-4.719" />
        </g>
      </defs>
    </svg>

    <div v-if="navOpen && !IS_ANDROID" class="nav-backdrop" @click="navOpen = false"></div>

    <SideBar
      v-if="!IS_ANDROID"
      :active-nav="activeNav"
      :list-tab="listTab"
      @search="openSearch"
      @list="openList"
      @dismiss="onSidebarDismiss"
    />

    <div class="workspace">
      <TopBar
        ref="topBarRef"
        :state="searchState"
        :loading="loading"
        :android="IS_ANDROID"
        :settings-open="activeNav === 'setting'"
        @search="search"
        @focus="onSearchFocus"
        @toggle-nav="navOpen = !navOpen"
        @home="goHome"
        @open-settings="openSettings"
        @close-settings="closeSettings"
      />

      <main class="content" :class="{ 'content-fixed': activeNav === 'favorite' || (activeNav === 'search' && !searched) }">
        <template v-if="activeNav === 'search'">
          <div v-if="!searched" class="blank-view">
            <div class="guess-title">{{ guessing ? '正在挑选…' : '私人FM' }}</div>
            <button
              class="guess-card"
              :class="{ 'is-active': inGuessQueue }"
              type="button"
              :disabled="guessing"
              :aria-label="inGuessQueue ? '正在播放私人FM' : '播放私人FM'"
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
                <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-play" /></svg>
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
                    <svg viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-eraser" /></svg>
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
                      <div class="download-meta">{{ item.singer }}<template v-if="item.albumName"> · {{ item.albumName }}</template><template v-if="item.interval"> · {{ item.interval }}</template></div>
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
                      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-delete" /></svg>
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

    <PlayerBar
      :time="playerTime"
      :track="displayTrack"
      :cover="currentCover"
      :fallback-info="currentFallbackInfo"
      :source-label="currentSourceLabel"
      :lyric-line="currentLyricLine"
      :resolving="Boolean(resolvingTrack)"
      :playing="isPlaying"
      :favorite="isFavorite(displayTrack)"
      :comment-open="commentOpen"
      :queue-open="queueOpen"
      :mode="playModeInfo"
      :volume="settings.volume"
      :muted="settings.muted"
      :android="IS_ANDROID"
      @seek="seekToValue"
      @volume="onVolumeInput"
      @prev="skip(-1)"
      @next="skip(1)"
      @toggle-play="togglePlay"
      @toggle-favorite="toggleFavorite(displayTrack)"
      @toggle-comments="toggleComments(); closeCtxMenu()"
      @cycle-mode="cyclePlayMode(); closeCtxMenu()"
      @toggle-queue="toggleQueue()"
      @toggle-mute="toggleMute"
      @toggle-lyric="toggleLyricFull()"
      @cover-error="onCoverError(displayTrack, currentCover)"
    />

    <Transition name="queue-drawer">
      <div v-if="queueOpen" class="queue-panel" :style="queuePanelStyle" @click.stop="closeCtxMenu">
        <div class="queue-head">
          <span>{{ inGuessQueue ? '私人FM' : '播放队列 · ' + playingList.length + ' 首' }}</span>
          <div class="queue-head-actions">
            <button v-if="playingList.length && !inGuessQueue" type="button" class="lx-text-btn" @click="clearQueue">清空队列</button>
            <button type="button" class="queue-close" aria-label="收起播放队列" @click="queueOpen = false">×</button>
          </div>
        </div>
        <template v-if="inGuessQueue">
          <ul class="queue-list queue-list-fm">
            <li v-if="current" class="queue-item list-row active">
              <span class="queue-name">{{ current.name }}</span>
              <span class="queue-singer">{{ current.singer }}</span>
            </li>
          </ul>
          <p class="queue-fm-hint">私人FM实时推荐歌曲，只显示当前播放。</p>
        </template>
        <ul v-else-if="playingList.length" ref="queueListEl" class="queue-list">
          <li
            v-for="(track, index) in playingList"
            :key="`${track.source || 'kw'}:${track.id}`"
            class="queue-item list-row"
            :class="{ active: index === currentIndex }"
            @dblclick="onQueueItemClick(index)"
            @contextmenu.prevent.stop="openQueueCtxMenu($event, index)"
          >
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
        <p class="hint">备份喜欢的音乐、设置、历史搜索、最近播放和上次播放；不含下载记录、本地音乐和第三方音源脚本。</p>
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
