import { computed, ref, watch } from 'vue'
import { convertFileSrc, invoke } from '@tauri-apps/api/core'
import {
  cleanMatchName,
  intervalSeconds,
  isBadBiliTitle,
  normalizeMatchText,
  scoreBiliCandidate,
  songNameVariants,
} from './match'
import {
  createTtlCache,
  errorMessage,
  locateOrInsertTrack,
  moveIndexAfterReorder,
  moveQueueItem,
  nextIndexAfterRemove,
  nextQueueIndex,
  nextSequentialIndex,
  friendlyError,
  normalizeMusicUrl,
  normalizeStoredTrack,
  pickQuality,
  pruneCache,
  removeQueueItem,
  resolvedKey,
  saveJson,
  sourceLabelOf,
} from './utils'
import { createExtrasLoader } from './useExtras.js'
import { createQueueStore } from './useQueue.js'
import {
  formatResolveFailure,
  isDowngradeRetryable,
  preferOnlineRoute,
  qualityAttempts,
} from './resolvePlan'

// 直链有时效（酷我通常在几十分钟内失效），超过 10 分钟重新解析
const RESOLVE_TTL = 10 * 60 * 1000

// B站兜底线路记忆：跨会话记住上次成功匹配的视频，避免每天重新搜索匹配
const BILI_ROUTE_KEY = 'any-music-bili-routes'
const BILI_ROUTE_TTL = 30 * 24 * 60 * 60 * 1000
const BILI_ROUTE_LIMIT = 2000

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
    onPlayed = () => {},
    onSkip = () => {},
    onComplete = () => {},
    onQueueEnd = async () => false,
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
  // 记录走 B站兜底播放的歌曲，播放条上明示来源和原视频标题
  const biliFallbackInfo = ref({})
  // 记录每首歌实际解析出的播放来源（音源/酷我/B站/本地）
  const playSourceInfo = ref({})
  const lastTrack = ref(null)
  // 正在解析地址的歌曲：立即显示在底栏，避免双击后长时间没有反馈
  const resolvingTrack = ref(null)

  const current = computed(() => playingList.value[currentIndex.value] ?? null)
  const displayTrack = computed(() => resolvingTrack.value || current.value || lastTrack.value)

  // 歌词与封面加载独立成模块，减少播放逻辑的体积
  const { fetchExtras } = createExtrasLoader({ extras, current, lastTrack, getActiveId })
  // 队列持久化独立成模块，只负责存取与恢复进度
  const {
    saveQueue,
    restoreQueue,
    clearPendingRestore,
    keepRestoreFor,
    pendingRestore,
    applyRestoreTime,
  } = createQueueStore({
    playingList,
    currentIndex,
    currentTime,
    audio,
    lastTrack,
    queueKey,
    fetchExtras,
  })

  let playSeq = 0
  let audioRetriedId = ''

  function loadBiliRoutes() {
    try {
      const parsed = JSON.parse(localStorage.getItem(BILI_ROUTE_KEY) || '{}')
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (_) {
      return {}
    }
  }

  const biliRoutes = loadBiliRoutes()

  function pruneBiliRoutes() {
    const now = Date.now()
    for (const [key, item] of Object.entries(biliRoutes)) {
      if (!item?.bvid || !item.at || now - item.at > BILI_ROUTE_TTL) delete biliRoutes[key]
    }
    const overflow = Object.keys(biliRoutes).length - BILI_ROUTE_LIMIT
    if (overflow <= 0) return
    Object.entries(biliRoutes)
      .sort((left, right) => (left[1].at || 0) - (right[1].at || 0))
      .slice(0, overflow)
      .forEach(([key]) => delete biliRoutes[key])
  }

  function getBiliRoute(track) {
    const key = resolvedKey(track)
    const item = biliRoutes[key]
    if (!item?.bvid) return null
    if (Date.now() - (item.at || 0) > BILI_ROUTE_TTL) {
      delete biliRoutes[key]
      return null
    }
    return item
  }

  function rememberBiliRoute(track, match) {
    if (!match?.songmid) return
    const key = resolvedKey(track)
    const prev = biliRoutes[key]
    const now = Date.now()
    // 一小时内重复播放同一首时只在内存里刷新，避免每次切歌都同步重写整个映射
    const keepAt = prev && now - (prev.at || 0) < 60 * 60 * 1000
    biliRoutes[key] = {
      bvid: match.songmid,
      title: match.name || '',
      singer: match.singer || '',
      interval: match.interval || '',
      at: keepAt ? prev.at : now,
    }
    pruneBiliRoutes()
    if (keepAt) return
    saveJson(BILI_ROUTE_KEY, biliRoutes)
  }

  function forgetBiliRoute(track) {
    const key = resolvedKey(track)
    if (!biliRoutes[key]) return
    delete biliRoutes[key]
    saveJson(BILI_ROUTE_KEY, biliRoutes)
  }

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
    clearPendingRestore()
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

  // 音源连续硬失败时熔断：避免音源整体故障后每首歌都白等一轮超时
  const SOURCE_BREAK_AFTER = 3
  // 梯度退避，封顶 6 小时；每次冷却结束只放行一次半开试探
  const SOURCE_BREAK_STEPS = [5 * 60 * 1000, 30 * 60 * 1000, 2 * 60 * 60 * 1000, 6 * 60 * 60 * 1000]
  // 第三方音源常常“时好时坏”，连续失败会被一次成功清零；
  // 再用最近 10 分钟的失败率兜底，避免一直在成功/超时之间反复等待
  const SOURCE_FAIL_WINDOW = 10 * 60 * 1000
  const SOURCE_FAIL_WINDOW_MIN = 4
  const SOURCE_FAIL_WINDOW_RATE = 0.5
  // 音源独立超时：超时即放弃并切 B站，不再拖到整体预算耗尽
  const SOURCE_TIMEOUT = 3500
  // B站兜底整体预算：断网时避免在搜索上白等
  const BILI_FALLBACK_TIMEOUT = 7000
  let sourceFailStreak = 0
  let sourceBreakLevel = 0
  let sourceBreakUntil = 0
  let sourceHistory = []
  // 刚恢复后的短暂观察期：避免一次成功后又因窗口里的旧失败立刻再次熔断
  let sourceGraceUntil = 0

  function withTimeout(promise, ms, message = '请求超时') {
    let timer
    return Promise.race([
      promise.finally(() => clearTimeout(timer)),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms)
      }),
    ])
  }

  function isTimeoutError(err) {
    return /超时|timeout|timed out/i.test(String(err?.message || err || ''))
  }

  // 沙箱未就绪、没有启用音源这类问题不是音源本身故障，不能计入熔断
  function isSourceSetupError(err) {
    return /沙箱尚未就绪|未启用任何音源|仅允许在主窗口执行/i.test(String(err?.message || err || ''))
  }

  function sourceCircuitOpen() {
    if (!sourceBreakUntil) return false
    if (Date.now() < sourceBreakUntil) return true
    // 冷却结束，放行一次试探
    sourceBreakUntil = 0
    return false
  }
  function pruneSourceHistory(now = Date.now()) {
    sourceHistory = sourceHistory.filter(item => now - item.at <= SOURCE_FAIL_WINDOW)
    if (sourceHistory.length > 20) sourceHistory = sourceHistory.slice(-20)
  }
  // 只统计基础设施类失败（超时、网络、脚本异常、坏地址），版权或空结果不算
  function noteSourceHardFailure() {
    const now = Date.now()
    sourceHistory.push({ at: now, ok: false })
    pruneSourceHistory(now)
    sourceFailStreak += 1
    // 连续失败没到阈值时，再看最近窗口的失败率，覆盖“失败一次、成功一次”的情况
    const fails = sourceHistory.filter(item => !item.ok).length
    const rateBad =
      now >= sourceGraceUntil &&
      sourceHistory.length >= SOURCE_FAIL_WINDOW_MIN &&
      fails / sourceHistory.length >= SOURCE_FAIL_WINDOW_RATE
    if (sourceFailStreak < SOURCE_BREAK_AFTER && !rateBad) return
    const wait = SOURCE_BREAK_STEPS[Math.min(sourceBreakLevel, SOURCE_BREAK_STEPS.length - 1)]
    sourceBreakUntil = Date.now() + wait
    sourceBreakLevel = Math.min(sourceBreakLevel + 1, SOURCE_BREAK_STEPS.length - 1)
  }
  // 单次成功只记录，不清空历史，避免一次侥幸成功让不稳定的音源立刻恢复全量请求
  function recordSourceSuccess() {
    sourceFailStreak = 0
    sourceBreakLevel = 0
    sourceBreakUntil = 0
    sourceGraceUntil = Date.now() + 2 * 60 * 1000
    sourceHistory.push({ at: Date.now(), ok: true })
    pruneSourceHistory()
  }
  // 切换/重新加载音源时清空历史，旧音源的失败不能算到新音源头上
  function resetSourceHealth() {
    sourceFailStreak = 0
    sourceBreakLevel = 0
    sourceBreakUntil = 0
    sourceGraceUntil = 0
    sourceHistory = []
  }
  function markProbeFailed(track, provider) {
    if (probeFailures.size >= 200) {
      probeFailures.delete(probeFailures.keys().next().value)
    }
    probeFailures.set(probeKey(track, provider), Date.now())
  }
  // 地址拿到了但播放器不支持该媒体（格式/编码问题）：标记来源失败，重解析时跳过它去试下一个源
  function markUnsupportedSource(track, via) {
    const text = String(via || '')
    if (text.startsWith('酷我')) markProbeFailed(track, 'kw')
    else if (text.startsWith('音源')) markProbeFailed(track, 'source')
    else if (text.startsWith('B站')) markProbeFailed(track, 'bili')
  }
  // 浏览器原生的媒体错误对用户没有意义，转成可读说明
  function playErrorText(err) {
    if (err?.name === 'NotSupportedError') return '当前来源返回的音频格式不受支持'
    return String(err)
  }
  // 探测命令本身超时/网络异常时放行，交给播放器判断，避免误杀可用地址
  // markFailure=false 用于试探记住的兜底线路：失败只清记忆，不能连带封掉 B站备用源
  async function urlPlayable(track, provider, url, markFailure = true) {
    if (!url) return false
    try {
      const ok = await invoke('probe_audio_url', { url })
      if (!ok && markFailure) markProbeFailed(track, provider)
      return ok
    } catch (_) {
      return true
    }
  }

  // 打包后页面是安全来源，HTTP 音频会被混合内容策略拦截；
  // 远程地址统一先经 resolve_audio_url 解析最终 HTTPS，这里只做最后兜底。
  // 少数音源会返回明文 http 地址，WebView 的安全策略会直接拒绝播放；
  // 同域 https 通常可用，探测通过就替换，失败仍保留原地址交给播放器判断。
  async function preferHttps(url) {
    if (!/^http:\/\//i.test(url || '')) return url
    // 本地代理（B站音频）没有 https，跳过探测
    if (/^http:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(url)) return url
    const secure = url.replace(/^http:\/\//i, 'https://')
    try {
      return (await invoke('probe_audio_url', { url: secure })) ? secure : url
    } catch (_) {
      return url
    }
  }

  const RESOLVE_TIMEOUT = 20 * 1000
  // 整链预算：超过 20 秒直接报错，避免多级来源串行等待过久
  async function resolveTrackUrl(track, force = false) {
    let timer
    try {
      const result = await Promise.race([
        resolveTrackUrlInner(track, force),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('音源响应超时，请检查网络后重试')), RESOLVE_TIMEOUT)
        }),
      ])
      return { ...result, url: await preferHttps(result.url) }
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
    // B站是内置平台，不走自定义音源；解析结果同样走缓存，避免重复请求
    if (track?.source === 'bili') {
      const cached = getResolvedEntry(track)
      if (!force && cached) return { url: cached.url, via: cached.via || 'B站（缓存）', quality: 'B站音频' }
      if (probeSkipped(track, 'bili')) throw new Error('B站音频暂时不可用，请稍后重试')
      // resolve_bili_url 内部已校验上游音频流，这里不再重复探测
      const url = await invoke('resolve_bili_url', {
        bvid: track.songmid,
        name: track.name || '',
        interval: track.interval || '',
      })
      setResolvedUrl(track, url, 'B站')
      return { url, via: 'B站', quality: 'B站音频' }
    }
    const cached = getResolvedEntry(track)
    if (!force && cached) return { url: cached.url, via: cached.via || '缓存', quality: '缓存' }

    // 上次靠 B站兜底播放的歌，直接用记住的视频取流，省去搜索匹配的等待。
    // 但酷我/网易云歌曲在音源健康时仍先走在线线路：记忆只用于提速，
    // 不能把一次临时故障固化成长期音质降级。
    const rememberedBili = getBiliRoute(track)
    const preferOnline = preferOnlineRoute({
      source: track?.source,
      hasSource: Boolean(getActiveId()),
      circuitOpen: sourceCircuitOpen(),
    })
    if (rememberedBili && !preferOnline && !probeSkipped(track, 'bili')) {
      try {
        // 记住的线路仍做一次轻量探测：命中坏视频时在解析阶段就回退，
        // 不要等用户看到播放失败；探测失败不连带封掉 B站备用源
        const url = await invoke('resolve_bili_url', {
          bvid: rememberedBili.bvid,
          name: rememberedBili.title || track.name || '',
          interval: rememberedBili.interval || track.interval || '',
        })
        if (!(await urlPlayable(track, 'bili', url, false))) throw new Error('记住的B站线路不可用')
        setResolvedUrl(track, url, 'B站备用源')
        biliFallbackInfo.value[resolvedKey(track)] = {
          title: rememberedBili.title,
          singer: rememberedBili.singer,
          interval: rememberedBili.interval,
          bvid: rememberedBili.bvid,
        }
        rememberBiliRoute(track, {
          songmid: rememberedBili.bvid,
          name: rememberedBili.title,
          singer: rememberedBili.singer,
          interval: rememberedBili.interval,
        })
        sourceResult.value = biliSourceText(rememberedBili)
        return { url, via: `B站备用源：${rememberedBili.title}`, quality: 'B站音频' }
      } catch (_) {
        forgetBiliRoute(track)
      }
    }

    const quality = pickQuality(track)
    const isKw = track.source === 'kw'
    let directError = ''

    // 酷我直连优先：官方取流接口少一跳，比第三方脚本更稳
    if (isKw) {
      if (probeSkipped(track, 'kw')) {
        directError = '酷我最近解析失败，已跳过'
      } else {
        try {
          // 音源/酷我常 302 到 HTTP CDN，先解析最终 https 地址，
          // 避免 WebView 按混合内容拦截后出现“显示播放但没进度”
          const url = await invoke('resolve_music_url', { songmid: track.songmid })
          const audioUrl = await invoke('resolve_audio_url', { url })
          setResolvedUrl(track, audioUrl, '酷我直连')
          clearBiliFallbackInfo(track)
          return { url: audioUrl, via: '酷我直连', quality: '酷我直连' }
        } catch (directErr) {
          directError = errorMessage(directErr)
        }
      }
    }

    // 直连失败或没有直连的平台，再用洛雪音源解析（通常音质更高）
    let sourceError = ''
    if (probeSkipped(track, 'source')) {
      sourceError = '音源最近解析失败，已跳过'
    } else if (!force && sourceCircuitOpen()) {
      sourceError = '音源暂时不可用，已跳过'
    } else if (!getActiveId()) {
      // 没有启用音源时不再请求脚本，直接走 B站兜底
      sourceError = ''
    } else {
      // 记录发起请求时的音源；等待期间用户可能切换音源，旧请求的成败不能算到新音源头上
      const sourceAt = getActiveId()
      // 非会员账号常拿不到 320k，但同一首歌的 128k 可以播。
      // 只在“脚本正常响应却没给出可用地址”时降一档重试；
      // 超时或网络错误说明脚本本身有问题，换成 128k 一样失败，重试没有意义
      const attempts = qualityAttempts(quality)
      for (let i = 0; i < attempts.length; i++) {
        const attemptQuality = attempts[i]
        // 重试前确认音源没被切走，否则这次请求的成败会记到新音源头上
        if (i > 0 && getActiveId() !== sourceAt) break
        const request = invoke('source_request', {
          action: 'musicUrl',
          info: { type: attemptQuality, musicInfo: track },
        })
        let retryable = false
        try {
          const result = await withTimeout(request, SOURCE_TIMEOUT, '音源响应超时')
          if (result?.error) {
            // 脚本正常返回错误（如无版权）属于单曲问题，不计入熔断
            sourceError = errorMessage(result.error)
            retryable = isDowngradeRetryable({ error: result.error })
          } else {
            const parsed = normalizeMusicUrl(result?.data ?? result)
            if (!parsed.url) {
              sourceError = '音源未返回 url'
              retryable = isDowngradeRetryable({ url: '' })
            } else {
              try {
                // 音源常 302 到 HTTP CDN，先解析最终 https 地址，
                // 避免 WebView 按混合内容拦截后出现“显示播放但没进度”
                const audioUrl = await invoke('resolve_audio_url', { url: parsed.url })
                if (getActiveId() === sourceAt) recordSourceSuccess()
                setResolvedUrl(track, audioUrl, '音源')
                clearBiliFallbackInfo(track)
                return { url: audioUrl, via: '音源', quality: parsed.quality || attemptQuality }
              } catch (resolveErr) {
                if (getActiveId() === sourceAt) noteSourceHardFailure()
                // resolve_audio_url 失败时返回的是 { code, message } 结构，统一取可读文本
                sourceError = errorMessage(resolveErr)
              }
            }
          }
        } catch (sourceErr) {
          // 超时可能只是音源这次慢，先不记失败：等底层请求真正结束后再判定，
          // 真正失败才计入熔断，避免把“慢”误报成“坏”
          if (isTimeoutError(sourceErr)) {
            request.then(
              () => {
                if (getActiveId() === sourceAt) recordSourceSuccess()
              },
              () => {
                if (getActiveId() === sourceAt) noteSourceHardFailure()
              },
            )
          } else if (getActiveId() === sourceAt && !isSourceSetupError(sourceErr)) {
            noteSourceHardFailure()
          }
          sourceError = errorMessage(sourceErr)
        }
        if (!retryable) break
      }
    }

    // 全部拿不到时最后切 B站。音源服务器不可达不代表本机断网，仍值得试一次；
    // 整体加预算，断网时也不会在搜索上白等太久
    const errors = [directError, sourceError].filter(Boolean).join(' ')
    let bili = null
    let biliExpired = false
    try {
      bili = await withTimeout(
        tryBiliFallback(track, () => biliExpired, force),
        BILI_FALLBACK_TIMEOUT,
        'B站兜底超时',
      )
    } catch (_) {
      biliExpired = true
      bili = null
    }
    if (bili) return bili
    throw new Error(formatResolveFailure({ isKw, errors }))
  }

  // B站搜索有频率风控，匹配过程中同一关键词短期复用结果
  const biliFallbackCache = createTtlCache(10 * 60 * 1000, 30)

  // 按歌曲时长选择 B站搜索区间：1=0-10 分钟，2=10-30，3=30-60，4=60 以上
  function biliDurationParam(interval) {
    const seconds = intervalSeconds(interval)
    if (!seconds) return null
    if (seconds <= 600) return 1
    if (seconds <= 1800) return 2
    if (seconds <= 3600) return 3
    return 4
  }

  async function searchBiliForFallback(keyword, duration, page = 0) {
    const cacheKey = `${keyword}|${duration ?? ''}|${page}`
    const cached = biliFallbackCache.get(cacheKey)
    if (cached) return cached
    const list = await invoke('search_bili', { keyword, limit: 20, page, duration })
    const items = Array.isArray(list) ? list : []
    biliFallbackCache.set(cacheKey, items)
    return items
  }

  // 多个关键词并行搜索，最慢的一个决定总耗时
  async function searchBiliBatch(keywords, duration, page = 0) {
    const lists = await Promise.allSettled(
      keywords.map(word => searchBiliForFallback(word, duration, page)),
    )
    const items = []
    for (const result of lists) {
      if (result.status !== 'fulfilled') continue
      items.push(...result.value)
    }
    return items
  }

  function collectBiliHits(track, items, relaxed) {
    const hits = []
    // 曲目自身带 Live/现场 标记时，同名标记的候选不再被排除
    const own = `${track?.name || ''} ${track?.albumName || ''}`
    for (const item of items) {
      if (isBadBiliTitle(item.name, own)) continue
      const hit = scoreBiliCandidate(track, item, { relaxed })
      if (hit) hits.push(hit)
    }
    return hits
  }

  function rankBiliHits(hits, minScore) {
    hits.sort((left, right) => right.score - left.score)
    const unique = []
    for (const hit of hits) {
      // 分数过低宁可不播，避免配错歌
      if (hit.score < minScore) continue
      if (!unique.some(item => item.songmid === hit.item.songmid)) unique.push(hit.item)
      if (unique.length >= 3) break
    }
    return unique
  }

  // 酷我/音源都解析不到时，按「歌名 + 时长」在 B站找同一首歌，时长差越小越优先
  async function findBiliFallback(track) {
    const name = songNameVariants(track?.name, track?.singer)[0] || cleanMatchName(track?.name)
    if (!normalizeMatchText(name)) return null
    // 组合关键词命中率更高，纯歌名放最后；三个关键词并行搜索，最慢的一个决定总耗时
    const singer = String(track.singer || '').trim()
    // B 站搜索对词序不敏感，``歌手 歌名`` 与 ``歌名 歌手`` 属于重复请求，只发一条
    const keywords = [...new Set([`${singer} ${name}`.trim(), name])].filter(Boolean)

    const duration = biliDurationParam(track?.interval)
    const items = await searchBiliBatch(keywords, duration)
    const strict = rankBiliHits(collectBiliHits(track, items, false), 60)
    if (strict.length) return strict

    // 第一页没有可用结果时补查第二页：冷门歌曲常排在后面
    const more = await searchBiliBatch(keywords, duration, 1)
    if (more.length) items.push(...more)
    const strictMore = rankBiliHits(collectBiliHits(track, items, false), 60)
    if (strictMore.length) return strictMore

    // 严格匹配完全失败后，先用同一批结果放宽评分；
    // 但仍要求歌手命中或歌名完全一致，避免为了能播而配错歌
    const relaxed = rankBiliHits(collectBiliHits(track, items, true), 55)
    if (relaxed.length) return relaxed

    // 仍然没有时，去掉时长过滤做一次更宽的搜索；标题过滤不放宽，伴奏/翻唱/剪辑仍排除
    const broader = await searchBiliForFallback(keywords[0], null).catch(() => [])
    const broad = rankBiliHits(collectBiliHits(track, items.concat(broader || []), true), 55)
    return broad.length ? broad : null
  }

  // 没匹配到的结果也缓存，避免重试、切歌时反复请求 B站搜索
  const biliFallbackMiss = createTtlCache(10 * 60 * 1000, 50)
  function biliFallbackKey(track) {
    return `${normalizeMatchText(track?.name)}|${intervalSeconds(track?.interval)}|${normalizeMatchText(track?.singer)}`
  }

  function clearBiliFallbackInfo(track) {
    const key = resolvedKey(track)
    if (biliFallbackInfo.value[key]) delete biliFallbackInfo.value[key]
  }

  // B站 兜底的状态文案：直接写明当前音源是 B站，并给出视频标题、UP 主与时长。
  // B站 结果里的 singer 是 UP 主，不标注会被误读成原曲歌手
  function biliSourceText(info) {
    const detail = [info.singer ? `UP 主 ${info.singer}` : '', info.interval].filter(Boolean).join('，')
    const head = info.title ? `B站 音源：${info.title}` : 'B站 音源'
    return detail ? `${head}（${detail}）` : head
  }

  // 所有平台都失败时的最后兜底：切到 B站播放，封面/歌词仍沿用酷我结果
  // cancelled 用于兜底超时后阻止后台请求继续写入状态
  async function tryBiliFallback(track, cancelled = () => false, force = false) {
    if (!track || track.source === 'bili') return null
    // 用户主动重试时忽略探测跳过与负缓存，否则“重试”看起来像没生效
    if (!force && probeSkipped(track, 'bili')) return null
    const missKey = biliFallbackKey(track)
    if (!force && biliFallbackMiss.get(missKey)) return null
    try {
      const matches = await findBiliFallback(track)
      if (matches?.length) {
        for (const match of matches) {
          if (cancelled()) return null
          try {
            const url = await invoke('resolve_bili_url', {
              bvid: match.songmid,
              name: match.name || track.name || '',
              interval: match.interval || track.interval || '',
            })
            if (cancelled()) return null
            if (!(await urlPlayable(track, 'bili', url))) continue
            if (cancelled()) return null
            rememberBiliRoute(track, match)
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
            sourceResult.value = biliSourceText({ title: match.name, singer: match.singer, interval: match.interval })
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
      // 解析失败时旧音频可能还在播放，图标要跟随真实播放状态，不能一律显示成暂停
      isPlaying.value = Boolean(audio.value) && !audio.value.paused
      error.value = '无法解析播放地址：' + friendlyError(e)
      sourceResult.value = error.value
      return
    }
    if (seq !== playSeq) return
    resolvingTrack.value = null
    setPlaySource(track, resolved.via)
    // 记录来源和协议，排查打包环境问题时可快速区分 http/https
    const scheme = /^https:/i.test(resolved.url)
      ? 'https'
      : /^http:/i.test(resolved.url)
        ? 'http'
        : 'other'
    void invoke('debug_log', {
      text: `PLAY ${track.name} via=${resolved.via} scheme=${scheme}`,
    })
    const url = resolved.url
    // 解析成功，清掉“正在解析”提示；B站兜底等具体信息保留
    if (sourceResult.value === '正在解析播放地址…') sourceResult.value = ''
    // 上次进度只恢复到原来那首歌，避免串到新点击的歌曲
    const keepRestore = keepRestoreFor(track)
    playingList.value = list
    currentIndex.value = index
    // 从其他列表起播时清掉旧的私人FM队列，避免卡片误判为仍在队列中
    if (!isGuessQueue(list)) clearGuessQueue()
    currentTime.value = keepRestore ? pendingRestore() : 0
    saveLastTrack(track)
    onPlayed(track)
    void fetchExtras(track)
    if (audio.value.src !== url) audio.value.src = url
    audioRetriedId = ''
    try {
      await audio.value.play()
    } catch (e) {
      if (seq !== playSeq || e?.name === 'AbortError') return
      // 只有明确的格式/编码不支持才标记来源失败，网络抖动等临时错误不做误判
      if (e?.name === 'NotSupportedError') markUnsupportedSource(track, resolved.via)
      // B站兜底线路播放失败时清掉记忆，重试回到完整解析链重新选候选
      if (String(resolved.via || '').startsWith('B站备用源')) forgetBiliRoute(track)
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
        error.value = '无法播放：' + playErrorText(retryErr)
      }
    }
  }

  // 音频元素加载失败时（例如直链 403）同样重解析一次
  async function onAudioError() {
    const track = current.value
    // 清空队列/移除当前曲时会卸载 src，此时不应触发重新解析
    if (!track || !audio.value?.getAttribute('src')) return
    void invoke('debug_log', {
      text: `PLAY error ${track.name} code=${audio.value?.error?.code ?? 0}`,
    })
    // code 4 = MEDIA_ERR_SRC_NOT_SUPPORTED：格式/编码不支持，先标记来源失败再换源
    if (audio.value.error?.code === 4) {
      markUnsupportedSource(track, getResolvedEntry(track)?.via)
    }
    // B站兜底线路播放失败时清掉记忆，重试回到完整解析链重新选候选
    if (String(getResolvedEntry(track)?.via || '').startsWith('B站备用源')) forgetBiliRoute(track)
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
      error.value = '无法播放：' + playErrorText(e)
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
        error.value = '无法播放：' + friendlyError(e)
      })
    }
  }

  function nextTrackIndex(step) {
    return nextQueueIndex(currentIndex.value, step, playingList.value.length)
  }

  async function isLocalTrackMissing(track) {
    if (track?.source !== 'local' || !track.path) return false
    try {
      const missing = await invoke('check_local_paths', { paths: [track.path] })
      return Array.isArray(missing) && missing.includes(track.path)
    } catch (_) {
      return false
    }
  }

  // 切歌时跳过已缺失的本地文件，避免在列表末尾绕回时直接报“文件不存在”
  async function findPlayableIndex(start, step, length, list) {
    let index = start
    for (let i = 0; i < length; i++) {
      if (!(await isLocalTrackMissing(list[index]))) return index
      index = nextQueueIndex(index, step, length)
    }
    return -1
  }

  async function skip(step) {
    const seq = playSeq
    const trackAtStart = current.value
    // 往后切歌时把当前曲和已播时长交给推荐模块，由它判断是否算一次跳过
    if (step > 0 && trackAtStart) onSkip(trackAtStart, currentTime.value)
    if (!current.value && lastTrack.value) {
      // 队列还在时（例如取消收藏了当前曲）按队列继续切歌，不要重建单曲队列
      if (playingList.value.length) {
        const list = playingList.value
        const next = await findPlayableIndex(
          nextQueueIndex(currentIndex.value, step, list.length),
          step,
          list.length,
          list,
        )
        // 检查期间用户可能已经点了别的歌，旧切歌必须放弃，不能覆盖新选择
        if (seq !== playSeq || current.value !== trackAtStart) return
        if (next >= 0) void play(next, list)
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
    const next = await findPlayableIndex(nextTrackIndex(step), step, list.length, list)
    if (seq !== playSeq || current.value !== trackAtStart) return
    if (next < 0) return
    void play(next, list)
  }

  async function onEnded() {
    // 用户已经点了新歌、正在解析时，旧音频的 ended 事件不能再去切歌
    if (resolvingTrack.value) return
    if (settings.value.playMode === 'singleLoop') {
      if (!audio.value) return
      audio.value.currentTime = 0
      void audio.value.play().catch(e => {
        if (e?.name !== 'AbortError') error.value = '无法播放：' + friendlyError(e)
      })
      return
    }
    const seq = playSeq
    const trackAtStart = current.value
    // 自然播完一整首：交给推荐模块判断是否计入私人FM 的正反馈
    if (trackAtStart) onComplete(trackAtStart)
    // 顺序播放：放完列表最后一首就停止，途中缺失的本地文件直接跳过
    const list = playingList.value
    let next = nextSequentialIndex(currentIndex.value, list.length)
    while (next >= 0 && (await isLocalTrackMissing(list[next]))) {
      next = nextSequentialIndex(next, list.length)
    }
    if (seq !== playSeq || current.value !== trackAtStart) return
    if (next < 0) {
      // 私人FM 没有终点：队列放完时等一轮补歌，补上就继续播，补不到才停
      if (isGuessQueue(list) && (await onQueueEnd())) {
        if (seq !== playSeq || current.value !== trackAtStart) return
        if (playingList.value.length > currentIndex.value + 1) {
          void play(currentIndex.value + 1, playingList.value)
          return
        }
      }
      if (seq !== playSeq) return
      isPlaying.value = false
      // 队列放完后清掉私人FM标记，再点卡片会重新挑选
      clearGuessQueue()
      return
    }
    void play(next, list)
  }

  function seekBy(delta) {
    const total = duration.value
    if (!audio.value || !Number.isFinite(total) || total <= 0) return
    audio.value.currentTime = Math.min(total, Math.max(0, audio.value.currentTime + delta))
    currentTime.value = audio.value.currentTime
  }

  // 进度条滑块是 0~1000 的比例值，换算成实际播放时间
  function seekToValue(value) {
    const total = duration.value
    if (!audio.value || !Number.isFinite(total) || total <= 0) return
    audio.value.currentTime = (Number(value) / 1000) * total
    currentTime.value = audio.value.currentTime
  }

  function onTimeUpdate() {
    currentTime.value = audio.value?.currentTime ?? 0
    // 播放中每 5 秒落一次盘，避免频繁写 localStorage
    saveQueue()
  }

  function onLoadedMetadata() {
    duration.value = audio.value?.duration ?? 0
    // 恢复队列时等元数据就绪再定位到上次进度
    applyRestoreTime()
  }

  // 下一首播放：按 source:id 去重后插到当前曲之后，不写入收藏、最近播放等来源数组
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
        error.value = '无法播放：' + friendlyError(e)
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
  }
}
