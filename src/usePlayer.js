import { computed, ref, watch } from 'vue'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import {
  biliMatchKeywords,
  cleanMatchName,
  intervalSeconds,
  isBadBiliTitle,
  normalizeMatchText,
  scoreBiliCandidate,
} from './match'
import {
  SESSION_CACHE_LIMIT,
  createTtlCache,
  locateOrInsertTrack,
  moveIndexAfterReorder,
  moveQueueItem,
  nextIndexAfterRemove,
  nextQueueIndex,
  nextSequentialIndex,
  normalizeLyric,
  normalizeMusicUrl,
  normalizeStoredTrack,
  normalizeUrl,
  parseStoredQueue,
  pickQuality,
  pruneCache,
  removeQueueItem,
  resolvedKey,
  saveJson,
  serializeQueue,
  sourceLabelOf,
} from './utils'

// 直链有时效（酷我/QQ 通常在几十分钟内失效），超过 10 分钟重新解析
const RESOLVE_TTL = 10 * 60 * 1000

// 播放链路：播放队列、音频元素控制、播放地址解析与兜底。
// 界面状态（error/sourceResult/settings 等）仍由 App.vue 持有，通过参数注入。
export function usePlayer(options = {}) {
  const {
    error,
    sourceResult,
    settings,
    lastTrackKey = 'any-music-last-track',
    queueKey = 'any-music-queue',
    getActiveId = () => null,
    getDefaultList = () => [],
    findKwFallback,
    onPlayed = () => {},
    isGuessQueue = () => false,
    clearGuessQueue = () => {},
  } = options

  const audio = ref(null)
  const playingList = ref([])
  const currentIndex = ref(-1)
  const isPlaying = ref(false)
  const currentTime = ref(0)
  const duration = ref(0)
  const extras = ref({})
  const resolvedUrls = ref({})
  // 记录走 B 站兜底播放的歌曲，播放条上明示来源和原视频标题
  const biliFallbackInfo = ref({})
  // 记录每首歌实际解析出的播放来源（音源/酷我/QQ/B站/本地）
  const playSourceInfo = ref({})
  const lastTrack = ref(null)
  // 正在解析地址的歌曲：立即显示在底栏，避免双击后长时间没有反馈
  const resolvingTrack = ref(null)

  const current = computed(() => playingList.value[currentIndex.value] ?? null)
  const displayTrack = computed(() => resolvingTrack.value || current.value || lastTrack.value)

  let playSeq = 0
  let audioRetriedId = ''

  function getResolvedEntry(track) {
    const key = resolvedKey(track)
    const item = resolvedUrls.value[key]
    if (!item) return null
    if (Date.now() - item.at > RESOLVE_TTL) {
      delete resolvedUrls.value[key]
      return null
    }
    return item
  }
  function setResolvedUrl(track, url, via) {
    resolvedUrls.value[resolvedKey(track)] = { url, via: via || '', at: Date.now() }
    pruneCache(resolvedUrls.value)
  }
  function clearResolvedUrl(track) {
    delete resolvedUrls.value[resolvedKey(track)]
  }
  function setPlaySource(track, via) {
    const label = sourceLabelOf(via)
    if (!label) return
    playSourceInfo.value[resolvedKey(track)] = label
    pruneCache(playSourceInfo.value)
  }

  function restoreLastTrack() {
    try {
      const raw = localStorage.getItem(lastTrackKey)
      if (!raw) return
      const track = normalizeStoredTrack(JSON.parse(raw))
      // 本地歌曲没有 songmid，只校验 id 即可恢复展示
      if (!track) return
      lastTrack.value = track
      void fetchExtras(track)
    } catch (_) {}
  }

  function saveLastTrack(track) {
    if (!track) return
    lastTrack.value = { ...track }
    saveJson(lastTrackKey, track)
  }

  // 队列持久化：只存歌曲与进度，直链、封面、歌词重启后重新获取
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

  // 停止并卸载音频，用于清空队列或移除当前曲
  function resetAudio() {
    playSeq++
    resolvingTrack.value = null
    if (audio.value) {
      audio.value.pause()
      audio.value.removeAttribute('src')
      audio.value.load()
    }
    currentTime.value = 0
    duration.value = 0
    pendingRestoreTime = 0
    pendingRestoreTrackId = ''
  }

  // 在酷我结果里按「歌名 + 歌手」双重打分，避免同名歌曲配错歌词
  async function findBiliKwMatch(track) {
    const keywords = biliMatchKeywords(track.name).filter(item => item.length >= 2 && item.length <= 16)
    const singerHint = normalizeMatchText(track.singer)
    const hits = []
    for (const word of keywords.slice(0, 4)) {
      const target = normalizeMatchText(word)
      if (!target) continue
      let list = []
      try {
        list = await invoke('search_music', { keyword: word, limit: 5, page: 0 })
      } catch (_) {
        continue
      }
      for (const item of Array.isArray(list) ? list : []) {
        if (normalizeMatchText(item.name) !== target) continue
        let score = 10
        const singer = normalizeMatchText(item.singer)
        if (singerHint && singer.includes(singerHint)) score += 3
        hits.push({ item, score })
      }
    }
    const unique = []
    for (const hit of hits) {
      if (!unique.some(item => item.item.songmid === hit.item.songmid)) unique.push(hit)
    }
    if (!unique.length) return null
    // 歌手有明确命中时优先，避免同名歌选错版本
    const strong = unique.filter(hit => hit.score > 10)
    if (strong.length === 1) return strong[0].item
    // 标题里出现多首不同歌名（合集类视频），放弃匹配，宁可不显示也不配错歌词
    const names = new Set(unique.map(hit => normalizeMatchText(hit.item.name)))
    if (names.size > 1) return null
    return unique[0].item
  }

  // 网易云：优先用于歌词，缺封面时同时作为封面兜底（公开明文接口）
  async function tryNeteaseExtras(track) {
    const seconds = intervalSeconds(track.interval)
    const names =
      track.source === 'bili' ? biliMatchKeywords(track.name).slice(0, 3) : [track.name]
    const singer = track.source === 'bili' ? '' : track.singer || ''
    let cover = ''
    for (const name of names) {
      if (!String(name || '').trim()) continue
      try {
        const result = await invoke('netease_lyric', {
          name,
          singer,
          duration: seconds || null,
        })
        const text = normalizeLyric(result)
        const pic = normalizeUrl(result?.cover)
        // 有歌词时直接采用同一首歌的封面，避免和别的候选错配
        if (text.trim()) return { lyric: text, cover: pic }
        if (!cover && pic) cover = pic
      } catch (_) {}
    }
    return { lyric: '', cover }
  }

  async function tryKwLyric(track) {
    let songmid = track.songmid
    if (track.source !== 'kw') {
      const match =
        track.source === 'bili' ? await findBiliKwMatch(track) : await findKwFallback(track)
      if (!match) return ''
      songmid = match.songmid
    }
    return normalizeLyric(await invoke('get_kw_lyric', { songmid }))
  }

  // 同一首歌的封面/歌词请求合并，避免快速切歌或下载时重复发起
  const extrasLoading = new Map()
  function fetchExtras(track) {
    if (!track) return Promise.resolve()
    const id = track.id
    if (extras.value[id]) return Promise.resolve()
    const running = extrasLoading.get(id)
    if (running) return running
    const task = loadExtras(track).finally(() => extrasLoading.delete(id))
    extrasLoading.set(id, task)
    return task
  }

  async function loadExtras(track) {
    const id = track.id
    let cover = normalizeUrl(track.img)
    let lyric = ''

    if (track.source === 'local') {
      try {
        const media = await invoke('get_local_media', { path: track.path })
        if (typeof media?.cover === 'string' && media.cover.startsWith('data:image/')) cover = media.cover
        lyric = normalizeLyric(media?.lyric)
      } catch (_) {}
    } else {
      if (track.source === 'kw') {
        try {
          cover = normalizeUrl(await invoke('get_kw_pic', { songmid: track.songmid })) || cover
        } catch (_) {}
      } else if (track.source === 'tx') {
        if (track.albumId) cover = cover || `https://y.gtimg.cn/music/photo_new/T002R500x500M000${track.albumId}.jpg`
      } else if (track.source === 'bili') {
        // B 站图片有防盗链，封面改走本地代理
        if (cover) {
          try {
            cover = (await invoke('proxy_image', { url: cover })) || cover
          } catch (_) {}
        }
      }

      // 平台原生封面优先，缺失时才用网易云兜底
      if (!lyric || !cover) {
        const netease = await tryNeteaseExtras(track)
        if (!lyric) lyric = netease.lyric
        if (!cover) cover = netease.cover
      }
      if (!lyric) {
        try {
          lyric = await tryKwLyric(track)
        } catch (_) {}
      }
    }

    // B 站是内置平台，封面只走内置来源，不再走自定义音源兜底
    if (!cover && getActiveId() && track.source !== 'bili') {
      try {
        const result = await invoke('source_request', { action: 'pic', info: { musicInfo: track } })
        if (result?.error) throw new Error(result.error)
        cover = normalizeUrl(result?.data ?? result)
      } catch (_) {}
    }

    // 打包后页面运行在安全上下文，远程 http 封面会被 WebView 拦截（开发预览是 http 页面不受影响），统一走本地代理
    if (/^http:\/\//.test(cover) && !cover.includes('127.0.0.1')) {
      try {
        cover = (await invoke('proxy_image', { url: cover })) || cover
      } catch (_) {}
    }

    extras.value[id] = { cover, lyric }
    // 两者都没拿到通常是临时失败（网络/代理），不写缓存，下次播放可重试
    if (!cover && !lyric) delete extras.value[id]
    pruneCache(extras.value, SESSION_CACHE_LIMIT, [current.value?.id, lastTrack.value?.id].filter(Boolean))
    if (track.source === 'bili') {
      void invoke('debug_log', {
        text: `BILI_EXTRA id=${id} img=${track.img || '<none>'} cover=${cover || '<none>'} lyric=${lyric ? 'yes' : 'no'}`,
      })
    }
  }

  // 解析结果可用性探测：坏直链不进缓存，自动降级到下一个源
  const PROBE_FAIL_TTL = 5 * 60 * 1000
  const probeFailures = new Map()
  function probeKey(track, provider) {
    return `${resolvedKey(track)}|${provider}`
  }
  function probeSkipped(track, provider) {
    const key = probeKey(track, provider)
    const at = probeFailures.get(key)
    if (!at) return false
    if (Date.now() - at > PROBE_FAIL_TTL) {
      probeFailures.delete(key)
      return false
    }
    return true
  }
  function markProbeFailed(track, provider) {
    if (probeFailures.size >= 200) {
      probeFailures.delete(probeFailures.keys().next().value)
    }
    probeFailures.set(probeKey(track, provider), Date.now())
  }
  // 探测命令本身超时/网络异常时放行，交给播放器判断，避免误杀可用地址
  async function urlPlayable(track, provider, url) {
    if (!url) return false
    try {
      const ok = await invoke('probe_audio_url', { url })
      if (!ok) markProbeFailed(track, provider)
      return ok
    } catch (_) {
      return true
    }
  }

  const RESOLVE_TIMEOUT = 20 * 1000
  // 整链预算：超过 20 秒直接报错，避免多级来源串行等待过久
  async function resolveTrackUrl(track, force = false) {
    let timer
    try {
      return await Promise.race([
        resolveTrackUrlInner(track, force),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('音源响应超时，请检查网络后重试')), RESOLVE_TIMEOUT)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  async function resolveTrackUrlInner(track, force = false) {
    if (track?.source === 'local' && track.path) {
      // 资产协议默认拒绝所有路径，播放前由主窗口按需放行这一个音频文件
      await invoke('allow_local_file', { path: track.path })
      return { url: convertFileSrc(track.path), via: '本地文件', quality: '本地' }
    }
    // B 站是内置平台，不走自定义音源；解析结果同样走缓存，避免重复请求
    if (track?.source === 'bili') {
      const cached = getResolvedEntry(track)
      if (!force && cached) return { url: cached.url, via: cached.via || 'B站（缓存）', quality: 'B站音频' }
      if (probeSkipped(track, 'bili')) throw new Error('B 站音频暂时不可用，请稍后重试')
      const url = await invoke('resolve_bili_url', { bvid: track.songmid, name: track.name || '' })
      if (!(await urlPlayable(track, 'bili', url))) throw new Error('B 站音频无法播放，请稍后重试')
      setResolvedUrl(track, url, 'B站')
      return { url, via: 'B站', quality: 'B站音频' }
    }
    const cached = getResolvedEntry(track)
    if (!force && cached) return { url: cached.url, via: cached.via || '缓存', quality: '缓存' }

    const quality = pickQuality(track)
    let sourceError = ''
    if (probeSkipped(track, 'source')) {
      sourceError = '音源最近解析失败，已跳过'
    } else {
      try {
        const result = await invoke('source_request', {
          action: 'musicUrl',
          info: { type: quality, musicInfo: track },
        })
        if (result?.error) throw new Error(result.error)
        const parsed = normalizeMusicUrl(result?.data ?? result)
        if (!parsed.url) throw new Error('音源未返回 url')
        if (!(await urlPlayable(track, 'source', parsed.url))) throw new Error('音源返回的地址无法播放')
        setResolvedUrl(track, parsed.url, '音源')
        clearBiliFallbackInfo(track)
        return { url: parsed.url, via: '音源', quality: parsed.quality || quality }
      } catch (sourceErr) {
        sourceError = String(sourceErr)
      }
    }

    const isTx = track.source === 'tx'
    if (isTx) {
      let txError = ''
      let txUrl = ''
      if (probeSkipped(track, 'tx')) {
        txError = 'QQ 音乐最近解析失败，已跳过'
      } else {
        try {
          txUrl = await invoke('resolve_tx_url', { songmid: track.songmid, quality })
        } catch (txErr) {
          txError = String(txErr)
        }
      }
      if (txUrl && (await urlPlayable(track, 'tx', txUrl))) {
        const via = sourceError ? `QQ 音乐直连（音源失败：${sourceError}）` : 'QQ 音乐直连'
        setResolvedUrl(track, txUrl, via)
        clearBiliFallbackInfo(track)
        return { url: txUrl, via, quality: 'QQ 音乐直连' }
      }
      if (txUrl) txError = 'QQ 音乐返回的地址无法播放'
      let kwError = ''
      const fallback = probeSkipped(track, 'kw') ? null : await findKwFallback(track)
      if (fallback) {
        try {
          const url = await invoke('resolve_music_url', { songmid: fallback.songmid })
          if (await urlPlayable(track, 'kw', url)) {
            setResolvedUrl(track, url, '酷我备用源')
            clearBiliFallbackInfo(track)
            return { url, via: '酷我备用源', quality: '酷我备用源' }
          }
          kwError = '酷我返回的地址无法播放'
        } catch (kwErr) {
          kwError = String(kwErr)
        }
      } else if (probeSkipped(track, 'kw')) {
        kwError = '酷我最近解析失败，已跳过'
      }
      // QQ 和酷我都拿不到时，最后切 B 站；网络类错误直接报错，不再多等一轮请求
      const bili = isNetworkError(`${txError} ${kwError}`) ? null : await tryBiliFallback(track)
      if (bili) return bili
      throw new Error(
        `QQ 音乐无法播放（可能需要会员），${kwError || '酷我也未找到同曲'}，B 站也未匹配到可播放内容${sourceHint(sourceError)}`,
      )
    }

    let kwError = ''
    if (probeSkipped(track, 'kw')) {
      kwError = '酷我最近解析失败，已跳过'
    } else {
      try {
        const url = await invoke('resolve_music_url', { songmid: track.songmid })
        if (await urlPlayable(track, 'kw', url)) {
          const platform = '酷我直连'
          const via = sourceError ? `${platform}（音源失败：${sourceError}）` : platform
          setResolvedUrl(track, url, via)
          clearBiliFallbackInfo(track)
          return { url, via, quality: platform }
        }
        kwError = '酷我返回的地址无法播放'
      } catch (err) {
        kwError = String(err)
      }
    }
    const bili = isNetworkError(kwError) ? null : await tryBiliFallback(track)
    if (bili) return bili
    throw new Error(`${kwError}，B 站也未匹配到可播放内容${sourceHint(sourceError)}`)
  }

  // 把音源失败原因附在最终错误里，便于判断是音源问题还是平台无版权
  function sourceHint(sourceError) {
    if (!sourceError) return ''
    const detail = sourceError.length > 120 ? `${sourceError.slice(0, 120)}…` : sourceError
    const tip = /未返回链接|未返回歌词|返回结果格式不正确/.test(sourceError)
      ? '（该音源可能不支持此歌曲或平台，可更换音源或稍后重试）'
      : ''
    return `；音源失败：${detail}${tip}`
  }

  // B 站搜索有频率风控，匹配过程中同一关键词短期复用结果
  const biliFallbackCache = createTtlCache(10 * 60 * 1000, 30)

  async function searchBiliForFallback(keyword) {
    const cached = biliFallbackCache.get(keyword)
    if (cached) return cached
    const list = await invoke('search_bili', { keyword, limit: 10, page: 0 })
    const items = Array.isArray(list) ? list : []
    biliFallbackCache.set(keyword, items)
    return items
  }

  // 酷我/QQ 都解析不到时，按「歌名 + 时长」在 B 站找同一首歌，时长差越小越优先
  async function findBiliFallback(track) {
    const name = cleanMatchName(track?.name)
    if (!normalizeMatchText(name)) return null
    // B 站对「歌名+歌手」这种组合词常返回 0，纯歌名更可靠，所以先搜纯歌名
    const keywords = [...new Set([name, `${name} ${track.singer || ''}`.trim()])].filter(Boolean)

    const hits = []
    for (const word of keywords) {
      let list = []
      try {
        list = await searchBiliForFallback(word)
      } catch (_) {
        continue
      }
      for (const item of list) {
        if (isBadBiliTitle(item.name)) continue
        const hit = scoreBiliCandidate(track, item)
        if (hit) hits.push(hit)
      }
    }
    if (!hits.length) return null
    hits.sort((left, right) => right.score - left.score)
    const unique = []
    for (const hit of hits) {
      // 分数过低宁可不播，避免配错歌
      if (hit.score < 60) continue
      if (!unique.some(item => item.songmid === hit.item.songmid)) unique.push(hit.item)
      if (unique.length >= 3) break
    }
    return unique.length ? unique : null
  }

  // 没匹配到的结果也缓存，避免重试、切歌时反复请求 B 站搜索
  const biliFallbackMiss = createTtlCache(10 * 60 * 1000, 50)
  function biliFallbackKey(track) {
    return `${normalizeMatchText(track?.name)}|${intervalSeconds(track?.interval)}|${normalizeMatchText(track?.singer)}`
  }

  // 网络类错误不触发 B 站兜底，避免断网时还要白等多次请求
  function isNetworkError(text) {
    return /timed out|timeout|超时|dns|连接|connect|network|网络|请求失败|error sending|tls|ssl|proxy|unexpected end|broken pipe|stream closed|eof/i.test(
      String(text || ''),
    )
  }

  function clearBiliFallbackInfo(track) {
    const key = resolvedKey(track)
    if (biliFallbackInfo.value[key]) delete biliFallbackInfo.value[key]
  }

  // 所有平台都失败时的最后兜底：切到 B 站播放，封面/歌词仍沿用酷我结果
  async function tryBiliFallback(track) {
    if (!track || track.source === 'bili') return null
    if (probeSkipped(track, 'bili')) return null
    const missKey = biliFallbackKey(track)
    if (biliFallbackMiss.get(missKey)) return null
    try {
      const matches = await findBiliFallback(track)
      if (matches?.length) {
        for (const match of matches) {
          try {
            const url = await invoke('resolve_bili_url', {
              bvid: match.songmid,
              name: match.name || track.name || '',
            })
            if (!(await urlPlayable(track, 'bili', url))) continue
            setResolvedUrl(track, url, 'B站备用源')
            biliFallbackInfo.value[resolvedKey(track)] = {
              title: match.name,
              singer: match.singer,
              interval: match.interval,
              bvid: match.songmid,
            }
            void invoke('debug_log', {
              text: `BILI_FALLBACK hit ${track.name} - ${track.singer} len=${track.interval || '<none>'} -> ${match.songmid} ${match.name} len=${match.interval}`,
            })
            sourceResult.value = `已自动切换到 B 站：${match.name} · ${match.singer}（${match.interval}）`
            return { url, via: `B站备用源：${match.name}`, quality: 'B站音频' }
          } catch (_) {}
        }
      }
      biliFallbackMiss.set(missKey, true)
      void invoke('debug_log', {
        text: `BILI_FALLBACK none ${track.name} - ${track.singer} len=${track.interval || '<none>'}`,
      })
      return null
    } catch (e) {
      void invoke('debug_log', { text: `BILI_FALLBACK fail ${track.name} ${String(e)}` })
      return null
    }
  }

  async function play(index, list = getDefaultList()) {
    const track = list[index]
    if (!track || !audio.value) return
    const seq = ++playSeq
    error.value = ''
    resolvingTrack.value = track
    sourceResult.value = '正在解析播放地址…'
    let resolved
    try {
      resolved = await resolveTrackUrl(track)
    } catch (e) {
      if (seq !== playSeq) return
      resolvingTrack.value = null
      // 图标可能已按点击意图先切成暂停，解析失败时恢复
      isPlaying.value = false
      error.value = '无法解析播放地址：' + String(e)
      sourceResult.value = error.value
      return
    }
    if (seq !== playSeq) return
    resolvingTrack.value = null
    setPlaySource(track, resolved.via)
    const url = resolved.url
    // 解析成功，清掉“正在解析”提示；B 站兜底等具体信息保留
    if (sourceResult.value === '正在解析播放地址…') sourceResult.value = ''
    // 上次进度只恢复到原来那首歌，避免串到新点击的歌曲
    const keepRestore = pendingRestoreTime > 0 && track.id === pendingRestoreTrackId
    if (!keepRestore) {
      pendingRestoreTime = 0
      pendingRestoreTrackId = ''
    }
    playingList.value = list
    currentIndex.value = index
    // 从其他列表起播时清掉旧的猜你喜欢队列，避免卡片误判为仍在队列中
    if (!isGuessQueue(list)) clearGuessQueue()
    currentTime.value = keepRestore ? pendingRestoreTime : 0
    saveLastTrack(track)
    onPlayed(track)
    void fetchExtras(track)
    if (audio.value.src !== url) audio.value.src = url
    audioRetriedId = ''
    try {
      await audio.value.play()
    } catch (e) {
      if (seq !== playSeq || e?.name === 'AbortError') return
      // 直链可能已过期：清掉缓存重解析一次
      clearResolvedUrl(track)
      try {
        const retry = await resolveTrackUrl(track, true)
        if (seq !== playSeq) return
        audio.value.src = retry.url
        audio.value.load()
        await audio.value.play()
      } catch (retryErr) {
        // load()/切换 src 会中断上一个 play() 的 Promise，AbortError 属于正常打断
        if (seq !== playSeq || retryErr?.name === 'AbortError') return
        isPlaying.value = false
        error.value = '无法播放：' + String(retryErr)
      }
    }
  }

  // 音频元素加载失败时（例如直链 403）同样重解析一次
  async function onAudioError() {
    const track = current.value
    // 清空队列/移除当前曲时会卸载 src，此时不应触发重新解析
    if (!track || !audio.value?.getAttribute('src')) return
    if (audioRetriedId === track.id) {
      isPlaying.value = false
      error.value = '无法播放：音频加载失败'
      return
    }
    audioRetriedId = track.id
    const seq = playSeq
    clearResolvedUrl(track)
    try {
      const retry = await resolveTrackUrl(track, true)
      if (seq !== playSeq) return
      audio.value.src = retry.url
      audio.value.load()
      await audio.value.play()
    } catch (e) {
      if (seq !== playSeq || e?.name === 'AbortError') return
      isPlaying.value = false
      error.value = '无法播放：' + String(e)
    }
  }

  function togglePlay() {
    // 解析途中点击播放键视为取消这次切歌，回到当前曲的行为
    if (resolvingTrack.value) {
      playSeq++
      resolvingTrack.value = null
    }
    const track = current.value || lastTrack.value
    if (!audio.value || !track) return
    // 已从收藏移除当前歌曲时 current 会变空，但音频仍在播放同一首，此时应暂停而不是重新起播
    const continuing = Boolean(audio.value.getAttribute('src')) && lastTrack.value?.id === track.id
    if (current.value?.id !== track.id && !continuing) {
      const list = [track]
      playingList.value = list
      currentIndex.value = 0
      // 先切换按钮状态，解析完成前也有点击反馈
      isPlaying.value = true
      void play(0, list)
      return
    }
    if (isPlaying.value) {
      playSeq++
      // 不等原生 pause 事件，点击瞬间就停下并切回播放图标
      isPlaying.value = false
      audio.value.pause()
      // 解析途中被暂停时，清掉设置页残留的临时提示
      if (sourceResult.value === '正在解析播放地址…') sourceResult.value = ''
    } else if (!audio.value.getAttribute('src')) {
      // 恢复队列后首次播放需要联网解析，先给出即时反馈
      isPlaying.value = true
      void play(currentIndex.value, playingList.value)
    } else {
      const seq = ++playSeq
      isPlaying.value = true
      void audio.value.play().catch(e => {
        if (seq !== playSeq || e?.name === 'AbortError') return
        isPlaying.value = false
        error.value = '无法播放：' + String(e)
      })
    }
  }

  function nextTrackIndex(step) {
    return nextQueueIndex(currentIndex.value, step, playingList.value.length)
  }

  function skip(step) {
    if (!current.value && lastTrack.value) {
      // 队列还在时（例如取消收藏了当前曲）按队列继续切歌，不要重建单曲队列
      if (playingList.value.length) {
        void play(nextTrackIndex(step), playingList.value)
        return
      }
      const list = [lastTrack.value]
      playingList.value = list
      currentIndex.value = 0
      void play(0, list)
      return
    }
    const list = playingList.value
    if (!list.length) return
    const next = nextTrackIndex(step)
    if (next < 0) return
    void play(next, list)
  }

  function onEnded() {
    if (settings.value.playMode === 'singleLoop') {
      if (!audio.value) return
      audio.value.currentTime = 0
      void audio.value.play().catch(e => {
        if (e?.name !== 'AbortError') error.value = '无法播放：' + String(e)
      })
      return
    }
    // 顺序播放：放完列表最后一首就停止
    const next = nextSequentialIndex(currentIndex.value, playingList.value.length)
    if (next < 0) {
      isPlaying.value = false
      // 队列放完后清掉猜你喜欢标记，再点卡片会重新挑选
      clearGuessQueue()
      return
    }
    void play(next, playingList.value)
  }

  function seekBy(delta) {
    const total = duration.value
    if (!audio.value || !Number.isFinite(total) || total <= 0) return
    audio.value.currentTime = Math.min(total, Math.max(0, audio.value.currentTime + delta))
    currentTime.value = audio.value.currentTime
  }

  function onSeekInput(event) {
    const total = duration.value
    if (!audio.value || !Number.isFinite(total) || total <= 0) return
    audio.value.currentTime = (Number(event.target.value) / 1000) * total
    currentTime.value = audio.value.currentTime
  }

  function onTimeUpdate() {
    currentTime.value = audio.value?.currentTime ?? 0
    // 播放中每 5 秒落一次盘，避免频繁写 localStorage
    saveQueue()
  }

  function onLoadedMetadata() {
    duration.value = audio.value?.duration ?? 0
    if (pendingRestoreTime > 0 && audio.value) {
      const total = audio.value.duration
      // 只有时长有效且进度未越界时才定位
      if (!Number.isFinite(total) || pendingRestoreTime < total) {
        audio.value.currentTime = pendingRestoreTime
        currentTime.value = pendingRestoreTime
      }
      pendingRestoreTime = 0
      pendingRestoreTrackId = ''
    }
  }

  // 下一首播放：复制一份插到当前曲之后，避免写进收藏、最近播放等来源数组
  // 下一首播放：按 source:id 去重后插到当前曲之后，避免队列出现重复项
  function enqueueTrack(track) {
    if (!track?.id) return
    const key = resolvedKey(track)
    const current = currentIndex.value
    if (current >= 0 && playingList.value[current] && resolvedKey(playingList.value[current]) === key) return
    const list = playingList.value.slice()
    let index = current
    // 从后往前移除已有同曲，并同步修正当前曲下标
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (resolvedKey(list[i]) !== key) continue
      list.splice(i, 1)
      if (i < index) index -= 1
    }
    const at = index >= 0 ? index + 1 : 0
    list.splice(at, 0, track)
    playingList.value = list
    if (current < 0) {
      currentIndex.value = at
      void play(at, list)
    } else {
      currentIndex.value = index
    }
  }

  // 单曲播放：保留现有队列，已存在则切换指针，不存在则插到当前曲之后播放
  function playTrack(track) {
    const { list, index } = locateOrInsertTrack(playingList.value, track, currentIndex.value)
    if (index < 0 || !list[index]) return
    // 双击当前曲：正在播放就忽略，暂停时从当前进度继续
    if (index === currentIndex.value && audio.value?.getAttribute('src')) {
      if (isPlaying.value) return
      const seq = ++playSeq
      void audio.value.play().catch(e => {
        if (seq !== playSeq || e?.name === 'AbortError') return
        error.value = '无法播放：' + String(e)
      })
      return
    }
    void play(index, list)
  }

  // 移除队列中的某一首：移除当前曲时自动续播下一首或回到上一首
  function removeFromQueue(index) {
    const list = playingList.value
    if (!Number.isInteger(index) || index < 0 || index >= list.length) return
    const next = removeQueueItem(list, index)
    const removingCurrent = index === currentIndex.value
    const wasPlaying = isPlaying.value
    if (!next.length) {
      resetAudio()
      playingList.value = next
      currentIndex.value = -1
      isPlaying.value = false
      clearGuessQueue()
      return
    }
    currentIndex.value = nextIndexAfterRemove(currentIndex.value, index, next.length)
    playingList.value = next
    if (removingCurrent) {
      if (wasPlaying) {
        void play(currentIndex.value, next)
        return
      }
      // 暂停状态下移除当前曲：只切换到下一首展示，不自动播放
      resetAudio()
      saveLastTrack(next[currentIndex.value])
      void fetchExtras(next[currentIndex.value])
    }
  }

  // 队列排序：把 from 位置的歌曲移动到 to，当前播放曲目保持不变
  function reorderQueue(from, to) {
    const list = playingList.value
    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return
    if (from < 0 || to < 0 || from >= list.length || to >= list.length) return
    playingList.value = moveQueueItem(list, from, to)
    currentIndex.value = moveIndexAfterReorder(currentIndex.value, from, to)
  }

  // 清空队列并停止播放，底栏保留上次歌曲信息
  function clearQueue() {
    resetAudio()
    playingList.value = []
    currentIndex.value = -1
    isPlaying.value = false
    clearGuessQueue()
    try { localStorage.removeItem(queueKey) } catch (_) {}
  }

  // 音量跟随设置实时生效（音频元素挂载后才可用）
  watch(
    [() => settings.value.volume, () => settings.value.muted, audio],
    () => {
      if (!audio.value) return
      audio.value.volume = settings.value.muted ? 0 : settings.value.volume
    },
    { immediate: true },
  )

  // 队列或当前曲变化时立即保存，播放进度由 timeupdate 节流保存
  watch([playingList, currentIndex], () => saveQueue(true))

  return {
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
  }
}
