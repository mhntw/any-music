import { computed, ref, watch } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { intervalSeconds, normalizeMatchText } from './match'
import { friendlyError, guessTrackKey, resolvedKey, saveJson, shuffleList, normalizeUrl, shuffleBySeed, daySeed } from './utils'
import guessCover1 from './assets/guess-cover-1.jpg'
import guessCover2 from './assets/guess-cover-2.jpg'
import guessCover3 from './assets/guess-cover-jay.jpg'
import guessCover4 from './assets/guess-cover-4.jpg'
import commonMusic from './assets/common-music.json'

// 每批目标 14 首：候选约 18 首（同歌手 10 + 本地 6 + 探索 2），
// 扣掉每位歌手最多 2 首、相邻不同人、同专辑 1 首的损失后约 14 首，
// 数字略小于候选量，避免循环为了凑数反复空转；不足的部分由补歌接管
const GUESS_LIMIT = 14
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

// 给网络任务加时间上限：超时或异常都返回兜底值，避免单次请求拖住整批生成
function withTimeout(task, fallback, ms = FM_TIMEOUT) {
  const guarded = Promise.resolve(task).catch(() => fallback)
  return Promise.race([
    guarded,
    new Promise(resolve => setTimeout(() => resolve(fallback), ms)),
  ])
}

// 私人FM卡片的封面拼贴缓存键
const GUESS_COVERS_KEY = 'any-music-guess-covers'

// 私人FM 的口味记录：按歌手累计「跳过 / 听完」，7 天后自动过期
const FM_TASTE_KEY = 'any-music-fm-taste'
const FM_TASTE_TTL = 7 * 24 * 60 * 60 * 1000
const FM_TASTE_LIMIT = 300
// 一首歌听了不到 30 秒就切走，视为一次跳过
const FM_SKIP_SECONDS = 30
// 队列剩余不足 3 首时在后台补歌，保证连续播放不断流
const FM_FILL_AHEAD = 3
const FM_FILL_BATCH = 10
// 网络请求上限：接口偶发卡住时不能一直等，超时就放弃这一批候选
const FM_TIMEOUT = 3000
const FM_EXPLORE_TIMEOUT = 6000
// 续播时保留当前曲之前 20 首，更早的已播歌曲从队列头部移除，避免队列无限增长
const FM_KEEP_BACK = 20
// 搜索/词库召回时排除非原版：伴奏、翻唱、现场、DJ、片段都不适合作为推荐
const BAD_VERSION =
  /(伴奏|纯音乐|伴唱|消音|和声|翻唱|片段|试听|铃声|串烧|现场|演唱会|音乐盒|八音盒|instrumental|karaoke|\bcover\b|\blive\b|\bdj\b|\bremix\b)/i
// 推荐曲目的合理时长（秒）：太短是片段，太长是串烧合集
const MIN_TRACK_SECONDS = 90
const MAX_TRACK_SECONDS = 600
// 私人FM 的已播记录：7 天内听过的歌不再重复推
const FM_SEEN_KEY = 'any-music-fm-seen'
const FM_SEEN_TTL = 7 * 24 * 60 * 60 * 1000
const FM_SEEN_LIMIT = 500

// 私人FM：收藏/最近播放加权抽歌手做种子，同歌手、本地池、词库探索位按配额混排；
// 播放中按跳过/听完调整歌手权重，队列快播完时自动续歌。播放与列表数据由 App.vue 注入。
export function useGuess(options = {}) {
  const { favorites, tempList, play, current, extras, error, findKwFallback, resolveTrackUrl, playingList, currentIndex } = options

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

  // 歌手名拆成单项：合唱歌曲按分隔符拆开，各自参与口味统计与种子抽取
  function singerParts(track) {
    return String(track?.singer || '')
      .split(/[/、,&，;；]/)
      .map(part => part.trim())
      .filter(Boolean)
  }

  // 歌手名规范化后作为口味键
  function artistKeysOf(track) {
    return singerParts(track).map(normalizeMatchText).filter(Boolean)
  }

  // 读取 7 天内的口味记录，返回 { 歌手键: { skip, like, at } }
  function readTasteStats() {
    let raw
    try {
      raw = JSON.parse(localStorage.getItem(FM_TASTE_KEY) || '{}')
    } catch (_) {
      return {}
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const now = Date.now()
    const stats = {}
    for (const [key, item] of Object.entries(raw)) {
      const at = Number(item?.at) || 0
      if (!key || !at || now - at > FM_TASTE_TTL) continue
      stats[key] = {
        skip: Math.max(0, Number(item.skip) || 0),
        like: Math.max(0, Number(item.like) || 0),
        at,
      }
    }
    return stats
  }

  // 记录一次反馈：type 为 skip（听不下去）或 like（完整播完）
  function recordTaste(artists, type) {
    if (!artists.length) return
    const stats = readTasteStats()
    const now = Date.now()
    for (const artist of artists) {
      const prev = stats[artist] || { skip: 0, like: 0 }
      stats[artist] = {
        skip: prev.skip + (type === 'skip' ? 1 : 0),
        like: prev.like + (type === 'like' ? 1 : 0),
        at: now,
      }
    }
    // 只保留最近的一批，避免长期累积无限增长
    const kept = Object.entries(stats)
      .sort((left, right) => right[1].at - left[1].at)
      .slice(0, FM_TASTE_LIMIT)
    saveJson(FM_TASTE_KEY, Object.fromEntries(kept))
  }

  // 净反馈分 = 听完次数 - 跳过次数：
  // <= -2 的歌手不再出现，-1 的歌手每批最多 1 首，>= +2 的放宽到 3 首
  function tasteRules() {
    const blocked = new Set()
    const soft = new Set()
    const boost = new Set()
    for (const [key, item] of Object.entries(readTasteStats())) {
      const net = item.like - item.skip
      if (net <= -2) blocked.add(key)
      else if (net === -1) soft.add(key)
      else if (net >= 2) boost.add(key)
    }
    return { blocked, soft, boost }
  }

  // 歌手是否命中某个名单
  function hitsArtists(track, list) {
    if (!list.size) return false
    return artistKeysOf(track).some(key => list.has(key))
  }

  // 同一首歌的稳定键：歌名+歌手归一化，跨来源、跨 id 都能对上
  function trackMatchKey(track) {
    return normalizeMatchText(`${track?.name || ''}${track?.singer || ''}`)
  }

  // 读取 7 天内的已播记录
  function readSeenKeys() {
    try {
      const raw = JSON.parse(localStorage.getItem(FM_SEEN_KEY) || '{}')
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Set()
      const now = Date.now()
      return new Set(
        Object.entries(raw)
          .filter(([, at]) => now - (Number(at) || 0) <= FM_SEEN_TTL)
          .map(([key]) => key),
      )
    } catch (_) {
      return new Set()
    }
  }

  // 记下这首已经播过，7 天内不再重复推荐
  function markSeen(track) {
    const key = trackMatchKey(track)
    if (!key) return
    let raw
    try {
      raw = JSON.parse(localStorage.getItem(FM_SEEN_KEY) || '{}')
    } catch (_) {
      raw = {}
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
    const now = Date.now()
    raw[key] = now
    const kept = Object.entries(raw)
      .filter(([, at]) => now - (Number(at) || 0) <= FM_SEEN_TTL)
      .sort((left, right) => (Number(right[1]) || 0) - (Number(left[1]) || 0))
      .slice(0, FM_SEEN_LIMIT)
    saveJson(FM_SEEN_KEY, Object.fromEntries(kept))
  }

  // 搜索/词库候选是否是可用的原版歌：剔除伴奏、翻唱、现场和异常时长。
  // 本地收藏不做这一步，用户主动收藏的版本要原样保留
  function isFreshCandidate(track) {
    if (!track?.id) return false
    if (BAD_VERSION.test(String(track.name || ''))) return false
    const seconds = intervalSeconds(track.interval)
    if (seconds && (seconds < MIN_TRACK_SECONDS || seconds > MAX_TRACK_SECONDS)) return false
    return true
  }

  // 候选过滤：排除已在本轮队列里的歌，以及被反复跳过的歌手
  function acceptTrack(track, exclude, blocked) {
    if (!track?.id) return false
    if (exclude?.has(guessTrackKey(track))) return false
    return !hitsArtists(track, blocked)
  }

  // 种子抽取：最近播放权重从 1 平滑衰减到 0.4，收藏固定 0.6，
  // 让电台跟着最近在听的东西走，而不是永远围着收藏里的几位歌手转；
  // 同一位歌手只取最高权重，避免多首歌重复叠加
  function pickSeedArtists(limit, blocked, boost) {
    const scores = new Map()
    const add = (track, weight) => {
      for (const name of singerParts(track)) {
        const key = normalizeMatchText(name)
        if (!key || blocked.has(key)) continue
        const gain = boost.has(key) ? weight * 1.4 : weight
        const prev = scores.get(key)
        if (!prev) scores.set(key, { name, score: gain })
        else if (gain > prev.score) prev.score = gain
      }
    }
    const recent = tempList.value.slice(0, 12)
    recent.forEach((track, i) => {
      add(track, 1 - 0.6 * (i / Math.max(1, recent.length - 1)))
    })
    for (const track of favorites.value) add(track, 0.6)
    const items = [...scores.values()]
    const picked = []
    while (picked.length < limit && items.length) {
      const total = items.reduce((sum, item) => sum + item.score, 0)
      let roll = Math.random() * total
      let index = 0
      for (; index < items.length - 1; index += 1) {
        roll -= items[index].score
        if (roll <= 0) break
      }
      picked.push(items[index].name)
      items.splice(index, 1)
    }
    return picked
  }

  // 本地池抽取：收藏权重 3，最近播放按位置从 1 平滑衰减到 0.5；
  // skipKeys 是最近听过的歌，避免脱队后又被重推
  function pickLocalTracks(limit, exclude, blocked, skipKeys) {
    const items = []
    const seen = new Set()
    for (const track of favorites.value) {
      if (!acceptTrack(track, exclude, blocked)) continue
      if (skipKeys?.has(trackMatchKey(track))) continue
      const key = guessTrackKey(track)
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ track, weight: 3 })
    }
    const recent = tempList.value
    for (let i = 0; i < recent.length; i += 1) {
      const track = recent[i]
      if (!acceptTrack(track, exclude, blocked)) continue
      if (skipKeys?.has(trackMatchKey(track))) continue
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

  // 只负责生成队列，不播放；预取、起播和续播共用。
  // exclude 用于续播时排除已在队列里的歌，limit 控制单批数量
  async function buildGuessQueue({ limit = GUESS_LIMIT, exclude = null } = {}) {
    const { blocked, soft, boost } = tasteRules()
    // 已听集合 = 收藏/最近 + 7 天内 FM 播过的，统一按歌名+歌手去重
    const seen = new Set()
    const heard = new Set()
    for (const track of [...favorites.value, ...tempList.value]) {
      if (!track?.id) continue
      seen.add(guessTrackKey(track))
      heard.add(trackMatchKey(track))
    }
    // 种子歌手按最近播放加权抽取，被反复跳过的歌手不再参与
    const seeds = pickSeedArtists(3, blocked, boost)
    const played = readSeenKeys()
    for (const key of played) heard.add(key)
    // 几个种子并行搜索：串行时最坏要等三次超时，并行只需等一次
    const seedResults = await Promise.all(
      shuffleList(seeds).map(async seed => ({
        seed,
        list: await withTimeout(invoke('search_music', { keyword: seed, limit: 8, page: 0 }), []),
      })),
    )
    const artistFresh = []
    for (const { seed, list } of seedResults) {
      if (artistFresh.length >= 10) break
      const seedKey = normalizeMatchText(seed)
      for (const track of Array.isArray(list) ? list : []) {
        if (!acceptTrack(track, exclude, blocked)) continue
        if (!isFreshCandidate(track)) continue
        if (!normalizeMatchText(track.singer).includes(seedKey)) continue
        const key = guessTrackKey(track)
        if (seen.has(key)) continue
        const match = trackMatchKey(track)
        if (heard.has(match)) continue
        seen.add(key)
        heard.add(match)
        artistFresh.push(track)
        if (artistFresh.length >= 10) break
      }
    }
    // 探索位：每批固定混入种子歌手之外的经典歌，避免电台越听越窄；
    // 冷启动没有种子时扩到 6 首，保证空白态也能凑出一队
    const explore = await withTimeout(
      pickExploreTracks(seeds, exclude, blocked, heard, seen),
      [],
      FM_EXPLORE_TIMEOUT,
    )
    // 配额混排：同歌手最多占本批 45%，其余由本地收藏和探索位填满，避免整批都是一个人
    const groups = [
      { tracks: shuffleList(artistFresh), max: Math.max(2, Math.round(limit * 0.45)), used: 0 },
      { tracks: pickLocalTracks(6, exclude, blocked, played), max: Infinity, used: 0 },
      { tracks: explore, max: Infinity, used: 0 },
    ]
    const queue = []
    const artistCount = new Map()
    const albumUsed = new Set()
    let lastArtists = []
    while (queue.length < limit && groups.some(group => group.tracks.length)) {
      for (const group of groups) {
        if (queue.length >= limit) break
        // 达到配额的组直接清空，避免剩下的候选把循环一直占着
        if (group.used >= group.max) {
          group.tracks.length = 0
          continue
        }
        const track = group.tracks.shift()
        if (!track) continue
        // 同一歌手最多 2 首（被跳过的 1 首、常听的 3 首），合唱曲按每位歌手分别计数
        const artists = artistKeysOf(track)
        let cap = 2
        if (hitsArtists(track, soft)) cap = 1
        else if (hitsArtists(track, boost)) cap = 3
        if (artists.some(key => (artistCount.get(key) || 0) >= cap)) continue
        // 相邻两首不要同一位歌手，同一张专辑最多 1 首
        if (artists.some(key => lastArtists.includes(key))) continue
        const album = normalizeMatchText(track.album || '')
        if (album && albumUsed.has(album)) continue
        for (const key of artists) artistCount.set(key, (artistCount.get(key) || 0) + 1)
        if (album) albumUsed.add(album)
        lastArtists = artists
        group.used += 1
        queue.push(track)
      }
    }
    return queue
  }

  // 探索位候选：从内置经典歌手池里抽，排除当前种子歌手、已跳过的歌手和已入队的歌
  async function pickExploreTracks(seeds, exclude, blocked, heard, seen) {
    const limit = seeds.length ? 2 : 6
    const seedKeys = new Set(seeds.map(normalizeMatchText))
    const picks = []
    const usedArtists = new Set()
    for (const item of shuffleList(commonMusic)) {
      if (picks.length >= limit) break
      if (!item?.name || !item?.singer) continue
      const artist = classicArtistOf(item.singer)
      if (!artist || usedArtists.has(artist) || seedKeys.has(artist)) continue
      if (blocked.has(artist)) continue
      usedArtists.add(artist)
      picks.push(item)
    }
    const tracks = await Promise.all(
      picks.map(item => findKwFallback({ name: item.name, singer: item.singer })),
    )
    const result = []
    for (const track of tracks) {
      if (!acceptTrack(track, exclude, blocked)) continue
      if (!isFreshCandidate(track)) continue
      const key = guessTrackKey(track)
      if (seen.has(key)) continue
      const match = trackMatchKey(track)
      if (heard.has(match)) continue
      seen.add(key)
      heard.add(match)
      result.push(track)
    }
    return result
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
      error.value = '生成私人FM失败：' + friendlyError(e)
    } finally {
      guessing.value = false
      starting.value = false
    }
  }

  // 当前曲是否还在私人FM 队列里
  function inGuessQueueNow(track) {
    const key = guessTrackKey(track)
    return guessQueueRef.some(item => guessTrackKey(item) === key)
  }

  // 私人FM：播放不足 30 秒就切走，记为一次跳过；无论听多久都记入已播
  function noteGuessSkip(track, playedSeconds) {
    if (!track?.id || !guessQueueRef) return
    if (!inGuessQueueNow(track)) return
    markSeen(track)
    if (!(Number(playedSeconds) < FM_SKIP_SECONDS)) return
    recordTaste(artistKeysOf(track), 'skip')
  }

  // 顺序播完一整首，记为一次喜欢：抵消跳过，并放宽该歌手的配额
  function noteGuessLike(track) {
    if (!track?.id || !guessQueueRef) return
    if (!inGuessQueueNow(track)) return
    markSeen(track)
    recordTaste(artistKeysOf(track), 'like')
  }

  // 队列快播完时后台续一批歌：私人FM不设终点，只有确实拿不到新歌时才停。
  // 正在补歌时复用同一个任务，播放走到末尾时可以直接等它出结果
  let fillingTask = null
  function fillGuessQueue() {
    if (fillingTask) return fillingTask
    if (!guessQueueRef || !playingList || !currentIndex) return Promise.resolve(false)
    const list = playingList.value
    if (list.length - currentIndex.value - 1 > FM_FILL_AHEAD) return Promise.resolve(false)
    fillingTask = appendToGuessQueue(list).finally(() => { fillingTask = null })
    return fillingTask
  }

  async function appendToGuessQueue(list) {
    try {
      const exclude = new Set(list.map(guessTrackKey))
      const more = await buildGuessQueue({ limit: FM_FILL_BATCH, exclude })
      // 补歌期间用户可能切到别的列表，旧结果直接丢弃
      if (!guessQueueRef || playingList.value !== list || !more.length) return false
      let merged = [...list, ...more]
      let index = currentIndex.value
      // 已播完的更早曲目不再需要，从头部移除，控制队列长度
      const drop = index - FM_KEEP_BACK
      if (drop > 0) {
        merged = merged.slice(drop)
        index -= drop
      }
      playingList.value = merged
      currentIndex.value = index
      // 用响应式数组本身续上标记，后续 play 传入的 list 与它引用一致
      setGuessQueue(playingList.value)
      return true
    } catch (_) {
      return false
    }
  }

  // 播放每前进一首就检查一次剩余数量，快播完时补歌
  if (playingList && currentIndex) {
    watch([playingList, currentIndex], () => {
      if (guessQueueRef) void fillGuessQueue()
    })
  }

  // 当前播放的歌曲是否属于私人FM队列（加歌进队列不会影响判断）
  const inGuessQueue = computed(() => Boolean(guessQueue.value) && inGuessQueueNow(current.value))

  // 私人FM卡片：只负责开始播放，不再切换暂停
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

  // 取样池 = 最近播放 + 收藏（与私人FM队列的数据来源一致）；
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
    noteGuessSkip,
    noteGuessLike,
    fillGuessQueue,
    loadGuessCovers,
    onGuessCoverError,
  }
}
