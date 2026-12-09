import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { open } from '@tauri-apps/plugin-dialog'
import { friendlyError, mergeLocalTracks, saveJson } from './utils'

const LOCAL_KEY = 'any-music-local-tracks'

// 本地音乐：列表持久化、导入与清空；播放仍由 App.vue 的播放链负责
export function useLocalMusic(onError) {
  const localTracks = ref([])

  function loadLocalTracks() {
    try {
      const raw = localStorage.getItem(LOCAL_KEY)
      const parsed = raw ? JSON.parse(raw) : []
      if (Array.isArray(parsed)) {
        localTracks.value = parsed
          .filter(item => item?.path)
          .map(item => ({ ...item, source: 'local' }))
      }
    } catch (_) {}
  }

  function saveLocalTracks() {
    saveJson(LOCAL_KEY, localTracks.value)
  }

  async function importLocalMusic() {
    try {
      const picked = await open({
        multiple: true,
        directory: false,
        title: '选择本地音乐',
        filters: [{ name: '音频文件', extensions: ['mp3', 'flac', 'm4a', 'aac', 'wav', 'ogg', 'opus'] }],
      })
      const paths = Array.isArray(picked) ? picked : picked ? [picked] : []
      if (!paths.length) return
      const loaded = await invoke('read_local_music', { paths })
      localTracks.value = mergeLocalTracks(localTracks.value, loaded)
      saveLocalTracks()
    } catch (e) {
      onError?.('导入本地音乐失败：' + friendlyError(e))
    }
  }

  function clearLocalTracks() {
    localTracks.value = []
    saveLocalTracks()
  }

  loadLocalTracks()

  return { localTracks, importLocalMusic, clearLocalTracks }
}
