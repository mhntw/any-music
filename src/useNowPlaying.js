import { computed, ref, watch, nextTick } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { lyricLineIndex, parseLrcText } from './match'
import { resolvedKey } from './utils'

// 播放模式图标取自 Lucide（ISC），全部使用 24×24 网格，不再需要单独补偿 viewBox
const PLAY_MODES = [
  { id: 'list', label: '顺序播放', icon: '#icon-list-order' },
  { id: 'singleLoop', label: '单曲循环', icon: '#icon-single-loop' },
]

// 当前播放展示：封面、来源标记、歌词定位、进度与播放模式。
// 播放器状态由 usePlayer 注入，模板绑定名保持不变。
export function useNowPlaying(options = {}) {
  const {
    displayTrack,
    extras,
    biliFallbackInfo,
    playSourceInfo,
    currentTime,
    duration,
    lyricFull,
    settings,
    updateSetting,
  } = options

  const currentExtras = computed(() => extras.value[resolvedKey(displayTrack.value)] ?? { cover: '', lyric: '' })
  const currentCover = computed(() => currentExtras.value.cover || '')
  const currentFallbackInfo = computed(() => biliFallbackInfo.value[resolvedKey(displayTrack.value)] || null)
  // 播放条上的来源标记；B 站兜底时改用更详细的视频信息
  const currentSourceLabel = computed(() => playSourceInfo.value[resolvedKey(displayTrack.value)] || '')
  const currentLyric = computed(() => currentExtras.value.lyric || '')
  const lyricStageRef = ref(null)
  const progressPercent = computed(() => {
    const total = Number.isFinite(duration.value) && duration.value > 0 ? duration.value : 0
    if (!total) return 0
    return Math.min(100, Math.max(0, (currentTime.value / total) * 100))
  })

  const playModeInfo = computed(() => PLAY_MODES.find(item => item.id === settings.value.playMode) || PLAY_MODES[0])

  function cyclePlayMode() {
    const index = PLAY_MODES.findIndex(item => item.id === settings.value.playMode)
    const next = PLAY_MODES[(index + 1) % PLAY_MODES.length]
    updateSetting('playMode', next.id)
  }

  const lyricLines = computed(() => parseLrcText(currentLyric.value))
  const currentLineIndex = computed(() => lyricLineIndex(lyricLines.value, currentTime.value))
  const currentLyricLine = computed(() => {
    if (lyricLines.value.length) {
      return currentLineIndex.value >= 0 ? lyricLines.value[currentLineIndex.value] : null
    }
    return currentLyric.value ? { time: 0, text: currentLyric.value } : null
  })

  // 原生平滑滚动，只隐藏滚动条、当前句不加粗，避免闪烁和跳动
  watch([lyricFull, currentLineIndex], async () => {
    if (!lyricFull.value) return
    await nextTick()
    const active = lyricStageRef.value?.querySelector('.lyric-stage-line.active')
    if (active?.scrollIntoView) active.scrollIntoView({ block: 'center', behavior: 'smooth' })
  })

  function clearCover(track) {
    const key = resolvedKey(track)
    if (extras.value[key]) extras.value[key].cover = ''
  }
  function onCoverError(track, url) {
    void invoke('debug_log', { text: `COVER_ERROR id=${track?.id} url=${url}` })
    clearCover(track)
  }

  return {
    currentCover,
    currentFallbackInfo,
    currentSourceLabel,
    currentLyric,
    lyricStageRef,
    progressPercent,
    playModeInfo,
    cyclePlayMode,
    lyricLines,
    currentLineIndex,
    currentLyricLine,
    onCoverError,
  }
}
