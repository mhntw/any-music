import { ref } from 'vue'
import { sameTrack, saveJson } from './utils'

// 收藏、最近播放、搜索历史：本地列表的读写与持久化。
// 播放队列与搜索入口由 App.vue 注入，避免耦合具体的播放实现。
export function useLibrary(options = {}) {
  const {
    keys: {
      favorites: favoritesKey = 'any-music-favorites',
      searchHistory: searchHistoryKey = 'any-music-search-history',
      tempList: tempListKey = 'any-music-temp-list',
    } = {},
    playingList,
    currentIndex,
    current,
    keyword,
    search,
  } = options

  const favorites = ref([])
  const searchHistory = ref([])
  const tempList = ref([])

  function loadFavorites() {
    try {
      const raw = localStorage.getItem(favoritesKey)
      if (raw) {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) favorites.value = parsed
      }
    } catch (_) {}
  }
  function saveFavorites() {
    saveJson(favoritesKey, favorites.value)
  }
  function isFavorite(track) {
    return favorites.value.some(item => sameTrack(item, track))
  }
  function toggleFavorite(track) {
    if (!track) return
    const index = favorites.value.findIndex(item => sameTrack(item, track))
    // 正在从“我的列表”播放时，增删会改变下标，需要同步保持当前歌曲不变
    const playingFromFav = playingList.value === favorites.value
    const cur = current.value
    if (index >= 0) favorites.value.splice(index, 1)
    else favorites.value.push({ ...track })
    if (playingFromFav && index >= 0) {
      if (sameTrack(cur, track)) currentIndex.value = -1
      else if (cur && index < currentIndex.value) currentIndex.value -= 1
    }
    saveFavorites()
  }

  function loadHistory() {
    try {
      const raw = localStorage.getItem(searchHistoryKey)
      const parsed = raw ? JSON.parse(raw) : []
      if (Array.isArray(parsed)) searchHistory.value = parsed.filter(item => typeof item === 'string')
    } catch (_) {}
    try {
      const raw = localStorage.getItem(tempListKey)
      const parsed = raw ? JSON.parse(raw) : []
      // 试听列表旧数据与新“最近播放”共用同一个存储键，只要求有 id
      if (Array.isArray(parsed)) tempList.value = parsed.filter(item => item?.id).slice(0, 100)
    } catch (_) {}
  }
  function saveSearchHistory() {
    saveJson(searchHistoryKey, searchHistory.value)
  }
  function saveTempList() {
    saveJson(tempListKey, tempList.value)
  }
  // 最近播放：每次成功播放记录一条，最新在前，按来源+id 去重，最多 100 条
  function addRecentTrack(track) {
    if (!track?.id) return
    // 正在从“最近播放”里播放时保持原有顺序，避免下标错位
    if (playingList.value === tempList.value) return
    const key = `${track.source || ''}:${track.id}`
    const rest = tempList.value.filter(item => `${item.source || ''}:${item.id}` !== key)
    tempList.value = [track, ...rest].slice(0, 100)
    saveTempList()
  }
  function clearTempList() {
    tempList.value = []
    saveTempList()
  }
  function addSearchHistory(word) {
    const text = word.trim()
    if (!text) return
    const index = searchHistory.value.indexOf(text)
    if (index === 0) return
    if (index > -1) searchHistory.value.splice(index, 1)
    if (searchHistory.value.length >= 15) searchHistory.value.splice(14, searchHistory.value.length - 14)
    searchHistory.value.unshift(text)
    saveSearchHistory()
  }
  function clearSearchHistory() {
    searchHistory.value = []
    saveSearchHistory()
  }
  function pickSearchHistory(word) {
    keyword.value = word
    void search()
  }

  loadFavorites()
  loadHistory()

  return {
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
  }
}
