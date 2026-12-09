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

// 直链有时效（酷我通常在几十分钟内失效），超过 10 分钟重新解析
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
  // 音源独立超时：超时即放弃并切 B站，不再拖到整体预算耗尽
  const SOURCE_TIMEOUT = 3500
  // B站兜底整体预算：断网时避免在搜索上白等
  const BILI_FALLBACK_TIMEOUT = 7000
  let sourceFailStreak = 0
  let sourceBreakLevel = 0
  let sourceBreakUntil = 0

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
  // 只统计基础设施类失败（超时、网络、脚本异常、坏地址），版权或空结果不算
  function noteSourceHardFailure() {
    sourceFailStreak += 1
    if (sourceFailStreak < SOURCE_BREAK_AFTER) return
    const wait = SOURCE_BREAK_STEPS[Math.min(sourceBreakLevel, SOURCE_BREAK_STEPS.length - 1)]
    sourceBreakUntil = Date.now() + wait
    sourceBreakLevel = Math.min(sourceBreakLevel + 1, SOURCE_BREAK_STEPS.length - 1)
  }
  function resetSourceHealth() {
    sourceFailStreak = 0
    sourceBreakLevel = 0
    sourceBreakUntil = 0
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
      const url = await invoke('resolve_bili_url', { bvid: track.songmid, name: track.name || '' })
      if (!(await urlPlayable(track, 'bili', url))) throw new Error('B站音频无法播放，请稍后重试')
      setResolvedUrl(track, url, 'B站')
      return { url, via: 'B站', quality: 'B站音频' }
    }
    const cached = getResolvedEntry(track)
    if (!force && cached) return { url: cached.url, via: cached.via || '缓存', quality: '缓存' }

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
          directError = String(directErr)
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
      const request = invoke('source_request', {
        action: 'musicUrl',
        info: { type: quality, musicInfo: track },
      })
      try {
        const result = await withTimeout(request, SOURCE_TIMEOUT, '音源响应超时')
        if (result?.error) {
          // 脚本正常返回错误（如无版权）属于单曲问题，不计入熔断
          sourceError = String(result.error)
        } else {
          const parsed = normalizeMusicUrl(result?.data ?? result)
          if (!parsed.url) {
            sourceError = '音源未返回 url'
          } else {
            try {
              // 音源常 302 到 HTTP CDN，先解析最终 https 地址，
              // 避免 WebView 按混合内容拦截后出现“显示播放但没进度”
              const audioUrl = await invoke('resolve_audio_url', { url: parsed.url })
              if (getActiveId() === sourceAt) resetSourceHealth()
              setResolvedUrl(track, audioUrl, '音源')
              clearBiliFallbackInfo(track)
              return { url: audioUrl, via: '音源', quality: parsed.quality || quality }
            } catch (resolveErr) {
              if (getActiveId() === sourceAt) noteSourceHardFailure()
              sourceError = String(resolveErr)
            }
          }
        }
      } catch (sourceErr) {
        // 超时可能只是音源这次慢，先不记失败：等底层请求真正结束后再判定，
        // 真正失败才计入熔断，避免把“慢”误报成“坏”
        if (isTimeoutError(sourceErr)) {
          request.then(
            () => {
              if (getActiveId() === sourceAt) resetSourceHealth()
            },
            () => {
              if (getActiveId() === sourceAt) noteSourceHardFailure()
            },
          )
        } else if (getActiveId() === sourceAt && !isSourceSetupError(sourceErr)) {
          noteSourceHardFailure()
        }
        sourceError = String(sourceErr)
      }
    }

    // 全部拿不到时最后切 B站。音源服务器不可达不代表本机断网，仍值得试一次；
    // 整体加预算，断网时也不会在搜索上白等太久
    const errors = [directError, sourceError].filter(Boolean).join(' ')
    let bili = null
    let biliExpired = false
    try {
      bili = await withTimeout(
        tryBiliFallback(track, () => biliExpired),
        BILI_FALLBACK_TIMEOUT,
        'B站兜底超时',
      )
    } catch (_) {
      biliExpired = true
      bili = null
    }
    if (bili) return bili
    const platform = isKw ? '酷我' : '音源'
    throw new Error(`${platform}无法播放，${errors || '未返回可用地址'}，B站也未匹配到可播放内容`)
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

  async function searchBiliForFallback(keyword, duration) {
    const cacheKey = `${keyword}|${duration ?? ''}`
    const cached = biliFallbackCache.get(cacheKey)
    if (cached) return cached
    const list = await invoke('search_bili', { keyword, limit: 20, page: 0, duration })
    const items = Array.isArray(list) ? list : []
    biliFallbackCache.set(cacheKey, items)
    return items
  }

  // 酷我/音源都解析不到时，按「歌名 + 时长」在 B站找同一首歌，时长差越小越优先
  async function findBiliFallback(track) {
    const name = songNameVariants(track?.name, track?.singer)[0] || cleanMatchName(track?.name)
    if (!normalizeMatchText(name)) return null
    // 组合关键词命中率更高，纯歌名放最后；三个关键词并行搜索，最慢的一个决定总耗时
    const singer = String(track.singer || '').trim()
    const keywords = [...new Set([`${singer} ${name}`.trim(), `${name} ${singer}`.trim(), name])].filter(
      Boolean,
    )

    const hits = []
    const duration = biliDurationParam(track?.interval)
    const lists = await Promise.allSettled(
      keywords.map(word => searchBiliForFallback(word, duration)),
    )
    for (const result of lists) {
      if (result.status !== 'fulfilled') continue
      for (const item of result.value) {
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

  // 没匹配到的结果也缓存，避免重试、切歌时反复请求 B站搜索
  const biliFallbackMiss = createTtlCache(10 * 60 * 1000, 50)
  function biliFallbackKey(track) {
    return `${normalizeMatchText(track?.name)}|${intervalSeconds(track?.interval)}|${normalizeMatchText(track?.singer)}`
  }

  function clearBiliFallbackInfo(track) {
    const key = resolvedKey(track)
    if (biliFallbackInfo.value[key]) delete biliFallbackInfo.value[key]
  }

  // 所有平台都失败时的最后兜底：切到 B站播放，封面/歌词仍沿用酷我结果
  // cancelled 用于兜底超时后阻止后台请求继续写入状态
  async function tryBiliFallback(track, cancelled = () => false) {
    if (!track || track.source === 'bili') return null
    if (probeSkipped(track, 'bili')) return null
    const missKey = biliFallbackKey(track)
    if (biliFallbackMiss.get(missKey)) return null
    try {
      const matches = await findBiliFallback(track)
      if (matches?.length) {
        for (const match of matches) {
          if (cancelled()) return null
          try {
            const url = await invoke('resolve_bili_url', {
              bvid: match.songmid,
              name: match.name || track.name || '',
            })
            if (cancelled()) return null
            if (!(await urlPlayable(track, 'bili', url))) continue
            if (cancelled()) return null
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
            sourceResult.value = `已自动切换到 B站：${match.name} · ${match.singer}（${match.interval}）`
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
    // 从其他列表起播时清掉旧的猜你喜欢队列，避免卡片误判为仍在队列中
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
        if (e?.name !== 'AbortError') error.value = '无法播放：' + friendlyError(e)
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
    onSeekInput,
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
