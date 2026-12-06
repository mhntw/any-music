import { parseStoredQueue, saveJson, serializeQueue } from './utils.js'

// 队列持久化：只存歌曲与进度，直链、封面、歌词重启后重新获取
export function createQueueStore({
  playingList,
  currentIndex,
  currentTime,
  audio,
  lastTrack,
  queueKey,
  fetchExtras,
}) {
  const QUEUE_SAVE_INTERVAL = 5000
  // 恢复队列后的待定位进度，等音频加载出元数据再应用
  let pendingRestoreTime = 0
  let pendingRestoreTrackId = ''
  let lastQueueSaveAt = 0

  function saveQueue(immediate = false) {
    const now = Date.now()
    if (!immediate && now - lastQueueSaveAt < QUEUE_SAVE_INTERVAL) return
    lastQueueSaveAt = now
    const snapshot = serializeQueue(
      playingList.value,
      currentIndex.value,
      audio.value?.currentTime || currentTime.value || 0,
    )
    saveJson(queueKey, snapshot)
  }

  // 启动恢复队列：只恢复展示，保持暂停，不自动播放
  function restoreQueue() {
    try {
      const raw = localStorage.getItem(queueKey)
      if (!raw) return false
      const snapshot = parseStoredQueue(raw)
      if (!snapshot) return false
      const { list, currentIndex: index, currentTime: time } = snapshot
      playingList.value = list
      currentIndex.value = index
      pendingRestoreTime = time
      pendingRestoreTrackId = list[index].id
      currentTime.value = pendingRestoreTime
      // 播放条继续展示上次歌曲的封面与歌词
      lastTrack.value = list[index]
      void fetchExtras(list[index])
      return true
    } catch (_) {
      return false
    }
  }

  function clearPendingRestore() {
    pendingRestoreTime = 0
    pendingRestoreTrackId = ''
  }

  // 上次进度只恢复到原来那首歌，避免串到新点击的歌曲
  function keepRestoreFor(track) {
    const keep = pendingRestoreTime > 0 && track?.id === pendingRestoreTrackId
    if (!keep) clearPendingRestore()
    return keep
  }

  function pendingRestore() {
    return pendingRestoreTime
  }

  // 音频元数据就绪后应用上次进度，时长无效或进度越界时只清除不定位
  function applyRestoreTime() {
    if (pendingRestoreTime <= 0 || !audio.value) return
    const total = audio.value.duration
    if (!Number.isFinite(total) || pendingRestoreTime < total) {
      audio.value.currentTime = pendingRestoreTime
      currentTime.value = pendingRestoreTime
    }
    clearPendingRestore()
  }

  return { saveQueue, restoreQueue, clearPendingRestore, keepRestoreFor, pendingRestore, applyRestoreTime }
}
