import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { normalizeMatchText } from './match'
import { friendlyError, guessTrackKey, resolvedKey, saveJson, shuffleList, normalizeUrl, shuffleBySeed, daySeed } from './utils'
import guessCover1 from './assets/guess-cover-1.jpg'
import guessCover2 from './assets/guess-cover-2.jpg'
import guessCover3 from './assets/guess-cover-jay.jpg'
import guessCover4 from './assets/guess-cover-4.jpg'
import commonMusic from './assets/common-music.json'

const GUESS_LIMIT = 20
// 冷启动固定歌手池：只从这些华语经典歌手里抽，避免随机到冷门曲目
// 黄家驹的作品在词库里以 Beyond 名义收录，两个名字并列
const CLASSIC_ARTISTS = new Set([
  '邓丽君', '罗大佑', '许冠杰', '崔健', '周杰伦', '李宗盛', '刘欢', '陶喆', '汪峰', '许巍',
  '刀郎', '张学友', '谭咏麟', '张国荣', '梅艳芳', '王菲', '毛阿敏', '黄家驹', 'Beyond',
  '刘德华', '周华健', '罗文', '费翔', '杨弦', '胡德夫', '李建复', '苏芮', '齐豫', '潘越云',
  '蔡琴', '王力宏', '林俊杰', '齐秦', '童安格', '张宇', '郑智化', '朴树', '李健', '老狼',
  '赵雷', '张雨生', '窦唯', '郑钧', '伍佰', '陈奕迅', '林忆莲', '张惠妹', '蔡依林', '李玟',
  '韩红', '腾格尔',
].map(normalizeMatchText))

// 合作歌曲可能是“周杰伦/费玉清”，拆开后返回命中的歌手；不在歌手池返回空串
function classicArtistOf(singer) {
  for (const part of String(singer || '').split(/[/、,&，;；]/)) {
    const name = normalizeMatchText(part)
    if (CLASSIC_ARTISTS.has(name)) return name
  }
  return ''
}

// 猜你喜欢卡片的封面拼贴缓存键
const GUESS_COVERS_KEY = 'any-music-guess-covers'

// 猜你喜欢：收藏/最近播放提取歌手做种子，用酷我搜索补充同歌手歌曲，
// 搜索失败或没有种子时退回本地打散。播放与列表数据由 App.vue 注入。
export function useGuess(options = {}) {
  const { favorites, tempList, play, current, extras, error, findKwFallback, resolveTrackUrl } = options

  const guessing = ref(false)
  // 队列已生成、正在等待第一首解析出声：先恢复卡片，避免一直显示“正在挑选…”
  const starting = ref(false)
  const guessQueue = ref(null)
  // 额外保存原始数组引用：ref 会把数组包成响应式代理，
  // 直接用 guessQueue.value === list 比较永远不成立，导致播放时误清标记
  let guessQueueRef = null
  function setGuessQueue(list) {
    guessQueueRef = list
    guessQueue.value = list
  }
  function isGuessQueue(list) {
    return Boolean(list) && list === guessQueueRef
  }
  function clearGuessQueue() {
    guessQueueRef = null
    guessQueue.value = null
  }
  const guessCovers = ref(readGuessCoversCache())
  let guessCoversLoading = false

  // 内置封面：邓丽君、罗大佑、周杰伦、崔健的经典专辑封面，无缓存时兜底展示
  const FALLBACK_COVERS = [guessCover1, guessCover2, guessCover3, guessCover4]

  // 本地池抽取：收藏权重 3，最近播放按位置从 1 平滑衰减到 0.5
  function pickLocalTracks(limit) {
    const items = []
    const seen = new Set()
    for (const track of favorites.value) {
      if (!track?.id) continue
      const key = guessTrackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ track, weight: 3 })
    }
    const recent = tempList.value
    for (let i = 0; i < recent.length; i += 1) {
      const track = recent[i]
      if (!track?.id) continue
      const key = guessTrackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ track, weight: 1 - 0.5 * (i / Math.max(1, recent.length - 1)) })
    }
    const picked = []
    while (picked.length < limit && items.length) {
      const total = items.reduce((sum, item) => sum + item.weight, 0)
      let roll = Math.random() * total
      let index = 0
      for (; index < items.length - 1; index += 1) {
        roll -= items[index].weight
        if (roll <= 0) break
      }
      picked.push(items[index].track)
      items.splice(index, 1)
    }
    return picked
  }

  // 只负责生成队列，不播放；预取和点击共用
  async function buildGuessQueue() {
    const pool = []
    const seen = new Set()
    for (const track of [...favorites.value, ...tempList.value]) {
      if (!track?.id) continue
      const key = guessTrackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      pool.push(track)
    }
    const seeds = []
    // 收藏优先，其次按最近播放顺序补充歌手种子
    for (const track of [...shuffleList(favorites.value), ...tempList.value]) {
      const singer = String(track?.singer || '').trim()
      if (!singer) continue
      // 合唱歌曲拆成单个歌手，逐个作为种子
      for (const part of singer.split(/[/、,&，;；]/)) {
        const name = part.trim()
        if (!name || seeds.includes(name)) continue
        seeds.push(name)
        if (seeds.length >= 3) break
      }
      if (seeds.length >= 3) break
    }
    const heard = new Set(pool.map(track => normalizeMatchText(`${track.name}${track.singer}`)))
    const artistFresh = []
    for (const seed of shuffleList(seeds)) {
      const seedKey = normalizeMatchText(seed)
      try {
        const list = await invoke('search_music', { keyword: seed, limit: 8, page: 0 })
        for (const track of Array.isArray(list) ? list : []) {
          if (!track?.id) continue
          if (!normalizeMatchText(track.singer).includes(seedKey)) continue
          const key = guessTrackKey(track)
          if (seen.has(key)) continue
          const match = normalizeMatchText(`${track.name}${track.singer}`)
          if (heard.has(match)) continue
          seen.add(key)
          heard.add(match)
          artistFresh.push(track)
          if (artistFresh.length >= 10) break
        }
      } catch (_) {}
      if (artistFresh.length >= 10) break
    }
    // 冷启动兜底：没有收藏/历史，或同歌手没取到内容时，
    // 从固定歌手池抽 6 位不同歌手的经典歌，按歌名+歌手在酷我找可播放版本
    const lexiconFresh = []
    if (seeds.length === 0 || !artistFresh.length) {
      const picks = []
      const usedArtists = new Set()
      for (const item of shuffleList(commonMusic)) {
        if (!item?.name || !item?.singer) continue
        const artist = classicArtistOf(item.singer)
        if (!artist || usedArtists.has(artist)) continue
        usedArtists.add(artist)
        picks.push(item)
        if (picks.length >= 6) break
      }
      const tracks = await Promise.all(
        picks.map(item => findKwFallback({ name: item.name, singer: item.singer })),
      )
      for (const track of tracks) {
        if (!track?.id) continue
        const key = guessTrackKey(track)
        if (seen.has(key)) continue
        const match = normalizeMatchText(`${track.name}${track.singer}`)
        if (heard.has(match)) continue
        seen.add(key)
        heard.add(match)
        lexiconFresh.push(track)
      }
    }
    // 本地收藏/最近、同歌手、内置词库三路轮流混排，避免连续同源
    const groups = [
      pickLocalTracks(6),
      shuffleList(artistFresh).slice(0, 8),
      shuffleList(lexiconFresh).slice(0, 6),
    ]
    const queue = []
    // 同一歌手最多 2 首，避免整批都是一个人
    const artistCount = new Map()
    while (queue.length < GUESS_LIMIT && groups.some(group => group.length)) {
      for (const group of groups) {
        if (queue.length >= GUESS_LIMIT) continue
        const track = group.shift()
        if (!track) continue
        const artist = normalizeMatchText(track.singer || '')
        if (artist) {
          const count = artistCount.get(artist) || 0
          if (count >= 2) continue
          artistCount.set(artist, count + 1)
        }
        queue.push(track)
      }
    }
    return queue
  }

  // 搜索页空白态提前生成队列，点击时不用再等“挑选”
  let prefetchTask = null
  let prefetchedQueue = null
  function prefetchGuessQueue() {
    if (prefetchTask || prefetchedQueue || guessQueue.value || guessing.value) return
    if (!favorites.value.length && !tempList.value.length) return
    prefetchTask = buildGuessQueue()
      .then(queue => {
        if (!queue.length) return null
        prefetchedQueue = queue
        // 顺手解析第一首，点击时能更快出声
        if (resolveTrackUrl) void resolveTrackUrl(queue[0]).catch(() => {})
        return queue
      })
      .catch(() => null)
      .finally(() => { prefetchTask = null })
  }

  async function playGuessYouLike() {
    if (guessing.value || starting.value) return
    guessing.value = true
    error.value = ''
    try {
      let queue = prefetchedQueue
      if (!queue && prefetchTask) queue = await prefetchTask
      prefetchedQueue = null
      if (!queue) queue = await buildGuessQueue()
      if (!queue.length) {
        error.value = '先喜欢或播放几首歌，再来试试'
        return
      }
      setGuessQueue(queue)
      // 队列已经拿到，立即恢复卡片；第一首解析出声交给底栏显示进度
      guessing.value = false
      starting.value = true
      await play(0, queue)
    } catch (e) {
      error.value = '生成猜你喜欢失败：' + friendlyError(e)
    } finally {
      guessing.value = false
      starting.value = false
    }
  }

  // 当前播放的歌曲是否属于猜你喜欢队列（加歌进队列不会影响判断）
  const inGuessQueue = computed(() => {
    const track = current.value
    if (!track || !guessQueue.value) return false
    const key = guessTrackKey(track)
    return guessQueue.value.some(item => guessTrackKey(item) === key)
  })

  // 猜你喜欢卡片：只负责开始播放，不再切换暂停
  function onGuessClick() {
    if (guessing.value || starting.value || inGuessQueue.value) return
    void playGuessYouLike()
  }

  function readGuessCoversCache() {
    try {
      const raw = localStorage.getItem(GUESS_COVERS_KEY)
      if (!raw) return []
      const list = JSON.parse(raw)
      return Array.isArray(list) ? list.filter(item => typeof item === 'string').slice(0, 4) : []
    } catch (_) {
      return []
    }
  }
  function saveGuessCoversCache(list) {
    saveJson(GUESS_COVERS_KEY, list)
  }

  async function resolveGuessCover(track) {
    const cached = extras.value[resolvedKey(track)]?.cover
    if (cached) return cached
    let url = ''
    if (track.source === 'kw' && track.songmid) {
      try {
        url = normalizeUrl(await invoke('get_kw_pic', { songmid: track.songmid }))
      } catch (_) {}
    }
    if (!url) url = normalizeUrl(track.img)
    // 打包后是安全上下文，http 封面会被 WebView 拦截，统一走本地代理
    if (/^http:\/\//.test(url)) {
      try {
        return (await invoke('proxy_image', { url })) || url
      } catch (_) {}
    }
    return url
  }

  // 取样池 = 最近播放 + 收藏（与猜你喜欢队列的数据来源一致）；
  // 用当天日期做洗牌种子：同一天内容没变就不跳动，跨天自动换一批
  async function loadGuessCovers() {
    if (guessCoversLoading) return
    const picks = []
    const seen = new Set()
    for (const track of shuffleBySeed([...tempList.value, ...favorites.value], daySeed())) {
      if (!track?.id) continue
      const key = guessTrackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      picks.push(track)
      if (picks.length >= 8) break
    }
    if (!picks.length) {
      guessCovers.value = []
      saveGuessCoversCache([])
      return
    }
    guessCoversLoading = true
    try {
      const urls = await Promise.all(picks.map(resolveGuessCover))
      // 同一专辑会返回相同封面，去重后最多取 4 张；
      // 不足 4 张时剩余格子继续显示内置封面，卡片始终是 4 格，不会抖动
      const covers = [...new Set(urls.filter(Boolean))].slice(0, 4)
      // 全部取图失败时保留已有封面，不覆盖缓存，方便下次再试
      if (covers.length) {
        guessCovers.value = covers
        saveGuessCoversCache(covers)
      }
    } finally {
      guessCoversLoading = false
    }
  }

  // 封面加载失败时隐藏该图，露出这一格内置的占位封面
  function onGuessCoverError(event) {
    event.target.style.visibility = 'hidden'
  }

  return {
    guessing,
    guessQueue,
    setGuessQueue,
    isGuessQueue,
    clearGuessQueue,
    guessCovers,
    FALLBACK_COVERS,
    inGuessQueue,
    onGuessClick,
    playGuessYouLike,
    prefetchGuessQueue,
    loadGuessCovers,
    onGuessCoverError,
  }
}
