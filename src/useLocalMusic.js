import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { friendlyError, mergeLocalTracks, saveJson } from './utils'

const LOCAL_KEY = 'any-music-local-tracks'

// 本地音乐：列表持久化、导入与清空；播放仍由 App.vue 的播放链负责
export function useLocalMusic(onError) {
  const localTracks = ref([])
  // 空字符串表示空闲，'file' / 'folder' 表示正在导入，按钮据此显示对应状态
  const localImportMode = ref('')
  // 最近一次检查中已不在磁盘上的文件路径
  const missingPaths = ref([])
  let missingCheckSeq = 0

  // 旧版本导入的本地曲目给分钟补过前导零（04:12），
  // 加载时统一成和其他平台一致的 4:12，无需重新导入
  function normalizeInterval(value) {
    return String(value || '').replace(/^0(?=\d:)/, '')
  }

  function loadLocalTracks() {
    try {
      const raw = localStorage.getItem(LOCAL_KEY)
      const parsed = raw ? JSON.parse(raw) : []
      if (Array.isArray(parsed)) {
        localTracks.value = parsed
          .filter(item => item?.path)
          .map(item => ({ ...item, source: 'local', interval: normalizeInterval(item.interval) }))
      }
    } catch (_) {}
  }

  // 旧记录可能没有时长：按文件路径补一次，避免列表整列显示 --:--
  async function fillMissingDurations() {
    const paths = localTracks.value
      .filter(item => item.path && (!item.interval || item.interval === '--:--'))
      .map(item => item.path)
    if (!paths.length) return
    try {
      const rows = await invoke('local_durations', { paths })
      const filled = new Map((Array.isArray(rows) ? rows : []).filter(row => Array.isArray(row) && row[1]))
      if (!filled.size) return
      localTracks.value = localTracks.value.map(item =>
        filled.has(item.path) ? { ...item, interval: filled.get(item.path) } : item,
      )
      saveLocalTracks()
    } catch (_) {}
  }

  function saveLocalTracks() {
    return saveJson(LOCAL_KEY, localTracks.value)
  }

  async function importLocalMusic() {
    if (localImportMode.value) return
    try {
      const picked = await open({
        multiple: true,
        directory: false,
        title: '选择本地音乐',
        filters: [{ name: '音频文件', extensions: ['mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'opus'] }],
      })
      const paths = Array.isArray(picked) ? picked : picked ? [picked] : []
      if (!paths.length) return
      localImportMode.value = 'file'
      const loaded = await invoke('read_local_music', { paths })
      localTracks.value = mergeLocalTracks(localTracks.value, loaded)
      if (!saveLocalTracks()) onError?.('本地曲库过大，本次导入未能保存，重启后会丢失')
    } catch (e) {
      onError?.('导入本地音乐失败：' + friendlyError(e))
    } finally {
      localImportMode.value = ''
    }
  }

  // 文件夹导入：递归扫描后与现有列表合并，返回本次汇总供界面提示
  async function importLocalFolder() {
    if (localImportMode.value) return null
    try {
      const picked = await open({
        multiple: false,
        directory: true,
        title: '选择音乐文件夹',
      })
      const folder = Array.isArray(picked) ? picked[0] : picked
      if (!folder) return null
      localImportMode.value = 'folder'
      const result = await invoke('scan_local_folder', { path: folder })
      const loaded = Array.isArray(result?.tracks) ? result.tracks : []
      const before = localTracks.value.length
      localTracks.value = mergeLocalTracks(localTracks.value, loaded)
      const saved = saveLocalTracks()
      const added = localTracks.value.length - before
      return {
        added,
        duplicates: Math.max(0, loaded.length - added),
        truncated: Boolean(result?.truncated),
        saved,
      }
    } catch (e) {
      onError?.('导入文件夹失败：' + friendlyError(e))
      return null
    } finally {
      localImportMode.value = ''
    }
  }

  function clearLocalTracks() {
    localTracks.value = []
    missingPaths.value = []
    saveLocalTracks()
  }

  // 打开本地列表时批量检查文件是否还在，避免逐首点开才发现失效
  async function checkLocalMissing() {
    const paths = localTracks.value.map(item => item.path).filter(Boolean)
    if (!paths.length) {
      missingPaths.value = []
      return
    }
    const seq = ++missingCheckSeq
    try {
      const missing = await invoke('check_local_paths', { paths })
      // 检查期间又发起新检查时，丢弃这次旧结果
      if (seq !== missingCheckSeq) return
      // 检查期间被移除的曲目不能再被标成缺失
      const current = new Set(localTracks.value.map(item => item.path).filter(Boolean))
      missingPaths.value = Array.isArray(missing) ? missing.filter(path => current.has(path)) : []
    } catch (_) {
      // 检查失败不影响列表使用，保留上一次结果
    }
  }

  // 只从列表移除记录，不删除磁盘文件；按路径匹配，避免旧对象引用失效
  function removeLocalTrack(track) {
    const path = track?.path
    if (!path) return
    localTracks.value = localTracks.value.filter(item => item.path !== path)
    missingPaths.value = missingPaths.value.filter(item => item !== path)
    saveLocalTracks()
  }

  // 批量移除所有已缺失的记录，返回移除数量；不动磁盘文件
  function removeMissingTracks() {
    if (!missingPaths.value.length) return 0
    const missing = new Set(missingPaths.value)
    const before = localTracks.value.length
    localTracks.value = localTracks.value.filter(item => !missing.has(item.path))
    missingPaths.value = []
    saveLocalTracks()
    return before - localTracks.value.length
  }

  loadLocalTracks()
  void fillMissingDurations()

  return {
    localTracks,
    localImportMode,
    missingPaths,
    importLocalMusic,
    importLocalFolder,
    checkLocalMissing,
    clearLocalTracks,
    removeLocalTrack,
    removeMissingTracks,
  }
}
