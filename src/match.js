// 歌词解析与 B 站匹配的纯函数，独立于界面，便于单独验证

import { pinyin } from 'pinyin-pro'

export function parseLrcText(text) {
  const lines = []
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const matches = [...rawLine.matchAll(/\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g)]
    if (!matches.length) continue
    const content = rawLine
      .replace(/\[[^\]]*\]/g, '')
      .replace(/<[^>]*>/g, '')
      .trim()
    if (!content) continue
    for (const match of matches) {
      let fraction = match[3] || '0'
      if (fraction.length === 1) fraction += '00'
      else if (fraction.length === 2) fraction += '0'
      lines.push({
        time: Number(match[1]) * 60 + Number(match[2]) + Number(fraction) / 1000,
        text: content,
      })
    }
  }
  return lines.sort((left, right) => left.time - right.time)
}

export function normalizeMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[\s\-_（）()【】[\].、,，!！?？'"·]/g, '')
}

// 搜索联想的拼音索引：全拼 + 首字母；非中文直接返回空，避免无意义的转换
const pinyinCache = new Map()
function pinyinIndex(text) {
  const raw = String(text || '')
  if (!/[\u4e00-\u9fa5]/.test(raw)) return { full: '', initials: '' }
  const cached = pinyinCache.get(raw)
  if (cached) return cached
  // 只转换汉字，括号里的 Live/Remix 等英文不参与拼音，避免首字母误命中
  const chinese = raw.replace(/[^\u4e00-\u9fa5]/g, '')
  if (!chinese) return { full: '', initials: '' }
  let syllables = []
  try {
    // 词库含大量多音字歌名，用 pinyin-pro 按上下文取音更准确
    syllables = pinyin(chinese, { toneType: 'none', type: 'array' })
      .map(item => String(item || '').toLowerCase())
      .filter(item => /^[a-z]+$/.test(item))
  } catch (_) {
    // 极少数环境转换失败时安静退化为纯文本匹配，不影响搜索
    return { full: '', initials: '' }
  }
  const index = {
    full: syllables.join(''),
    initials: syllables.map(item => item[0]).join(''),
  }
  // 内置词库约一万多条，缓存上限放宽到 20000，避免联想时反复转换
  if (pinyinCache.size >= 20000) pinyinCache.delete(pinyinCache.keys().next().value)
  pinyinCache.set(raw, index)
  return index
}

// 搜索联想打分：数值越小越靠前，Infinity 表示不匹配
export function searchSuggestionScore(text, query) {
  const name = normalizeMatchText(text)
  const target = normalizeMatchText(query)
  if (!name || !target) return Infinity
  if (name === target) return 0
  if (name.startsWith(target)) return 1
  if (name.includes(target)) return 2
  // 只有纯字母输入才做拼音匹配，中文输入不重复转换
  const latin = target.replace(/[^a-z]/g, '')
  if (!latin || latin.length !== target.length) return Infinity
  const { full, initials } = pinyinIndex(text)
  if (!full) return Infinity
  // 拼音完全一致时，原名更短的排前面（「起风了」优先于「起风了remix」）
  if (full === latin || initials === latin) return 2.5 + Math.min(name.length, 60) / 1000
  if (initials.startsWith(latin)) return 3
  if (full.startsWith(latin)) return 4
  if (full.includes(latin)) return 5
  return Infinity
}

export function matchSearchSuggestion(text, query) {
  return Number.isFinite(searchSuggestionScore(text, query))
}

// 去掉歌名里的括号版本后缀（如「(粤)」「(Live)」），避免影响 B 站标题匹配
export function cleanMatchName(name) {
  return String(name || '')
    .replace(/[（(【\[][^）)】\]]*[）)】\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// 去掉「歌名-《剧名》主题曲」这类副标题，B 站标题通常只写主歌名
export function primarySongName(name) {
  const text = String(name || '')
  const parts = text.split(/\s*[-–—]\s*/)
  if (parts.length < 2) return text
  const rest = parts.slice(1).join(' ')
  // 只有副标题带书名号或影视/主题曲标记时才截断，避免误伤「1-800-273-8255」这类歌名
  const isSubtitle =
    /《|主题曲|片头曲|片尾曲|插曲|推广曲|宣传曲|人物曲|角色曲|问心曲|电视剧|电影|动画|纪录片|原声|OST/i.test(rest)
  return isSubtitle ? parts[0].trim() : text
}

// 生成歌名候选：去合作歌手、去影视副标题、去结尾歌手，按优先级排列
export function songNameVariants(name, singer) {
  const base = cleanMatchName(name)
  const primary = primarySongName(base)
  // 去掉 feat./ft. 后面的合作歌手，注意 with 可能是歌名本身，不能剥
  const withoutFeat = primary.replace(/\s+(?:feat\.?|ft\.?)\s+.*$/i, '')
  const out = []
  const add = value => {
    const text = String(value || '').trim()
    if (text && !out.includes(text)) out.push(text)
  }
  add(withoutFeat)
  add(primary)
  // 歌名尾部带「- 歌手」时截掉歌手部分
  const singerKey = normalizeMatchText(singer)
  if (singerKey) {
    const parts = primary.split(/\s*[-–—]\s*/)
    if (parts.length > 1) {
      const tail = parts.slice(1).join(' ')
      if (normalizeMatchText(tail).includes(singerKey)) add(parts[0])
    }
  }
  add(base)
  return out
}

// 把「周杰伦/费玉清」「A & B」「A feat. B」拆成单个歌手，最多两个，用于歌词匹配
export function splitSingers(value) {
  const text = String(value || '').replace(/\s+(?:feat\.?|ft\.?)\s+/gi, '/')
  const parts = text
    .split(/\s*(?:\/|&|、|,|，|;|；)\s*/)
    .map(item => item.trim())
    .filter(Boolean)
  return [...new Set(parts)].slice(0, 2)
}

// 把 mm:ss 或纯秒数统一成秒，用于比对酷我/B站与结果的时长
export function intervalSeconds(value) {
  const text = String(value ?? '').trim()
  if (!text) return 0
  if (/^\d+$/.test(text)) return Number(text)
  const matched = /^(\d+):([0-5]?\d)$/.exec(text)
  return matched ? Number(matched[1]) * 60 + Number(matched[2]) : 0
}

// 二元组相似度（0~1），用于歌名近似匹配
function biliSimilarity(left, right) {
  const grams = text => {
    const chars = [...String(text || '')]
    const set = new Set()
    for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1])
    return set
  }
  const a = grams(left)
  const b = grams(right)
  if (!a.size || !b.size) return left === right ? 1 : 0
  let common = 0
  for (const gram of a) if (b.has(gram)) common++
  return (2 * common) / (a.size + b.size)
}

// B 站标题带这些词的通常是伴奏、翻唱、器乐演奏、教学等，不作为原曲兜底
const BILI_BAD_TITLE =
  /(伴奏|纯音乐|轻音乐|翻唱|翻弹|演奏|独奏|指弹|器乐|古琴|古筝|二胡|琵琶|笛子|长笛|葫芦丝|陶笛|埙|扬琴|卡林巴|八音盒|音乐盒|口琴|小提琴|大提琴|萨克斯|架子鼓|电子琴|手风琴|尤克里里|贝斯|钢琴|吉他|鼓谱|教学|曲谱|琴谱|简谱|五线谱|扒谱|串烧|合集|现场|演唱会|消音|和声|片段|试听|剪辑|混剪|群像|amv|纯享|dj|remix|加速|慢速)/i
// 调性标记（如「A调古琴曲」）同样是器乐向内容
const BILI_BAD_TONE = /[a-g][#♯b♭]?\s*调/i
export function isBadBiliTitle(title) {
  const text = String(title || '')
  return BILI_BAD_TITLE.test(text) || BILI_BAD_TONE.test(text)
}

// B 站候选打分：歌名 50 / 歌手 24 / 时长 20 / 播放量 10 / 官方 2
export function scoreBiliCandidate(track, item) {
  const itemName = normalizeMatchText(cleanMatchName(item.name))
  if (!itemName) return null

  const singerKey = normalizeMatchText(track?.singer)
  const singerHit =
    Boolean(singerKey) && normalizeMatchText(`${item.singer} ${item.name}`).includes(singerKey)

  // 对每个歌名变体分别算匹配度，取最接近的一个
  const keys = songNameVariants(track?.name, track?.singer)
    .map(value => normalizeMatchText(cleanMatchName(value)))
    .filter(Boolean)
  let best = null
  for (const key of keys) {
    if (key.length <= 2 && !singerHit) continue
    const exact = itemName.includes(key)
    // 有歌手证据时放宽相似度，容忍同音字和错字
    const similarity = exact ? 1 : biliSimilarity(key, itemName)
    const threshold = singerHit ? 0.65 : 0.8
    if (!exact && similarity < threshold) continue
    if (!best || similarity > best.similarity) best = { key, exact, similarity }
  }
  if (!best) return null

  const target = intervalSeconds(track?.interval)
  const seconds = intervalSeconds(item.interval)
  let durationScore = 0
  if (target) {
    // 时长未知（如多 P 合集）无法验证，直接放弃
    if (!seconds) return null
    const delta = Math.abs(seconds - target)
    if (delta <= 3) durationScore = 20
    else if (delta <= 8) durationScore = 14
    else if (delta <= 15) durationScore = 8
    else if (delta <= 30) durationScore = 3
    else return null
  } else if (!singerHit && !best.exact) {
    // 没有时长参考时，歌名和歌手至少要有一个对得上
    return null
  }

  const plays = Number(item.playCount) || 0
  const popularity = plays > 0 ? Math.min(10, Math.log10(1 + plays) * 2) : 0
  const official = singerHit && /官方|MV|音乐录影带/i.test(item.name) ? 2 : 0
  const score = Math.round(
    (best.exact ? 50 : 32) + (singerHit ? 24 : 0) + durationScore + popularity + official,
  )
  return { item, score }
}

// B 站标题常带画质、修复版、MV 等噪声，先拆出可搜索的候选歌名
export function biliMatchKeywords(title) {
  const base = String(title || '')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[（(][^）)]*[）)]/g, ' ')
    .replace(/《([^》]*)》/g, ' $1 ')
    .replace(/\d{3,4}\s*[pP]/g, ' ')
    .replace(
      /(MV|MAD|HD|HQ|4K|8K|无损|高清|超清|完整版|修复版|官方|字幕版|现场版|演唱会|live|新专辑|即将发行|首发|原唱|翻唱)/gi,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim()
  const parts = base
    .split(/\s*[-–—|｜]\s*/)
    .map(item => item.trim())
    .filter(Boolean)
  const tokens = base.split(/\s+/).filter(item => item.length >= 2 && item.length <= 20)
  return [...new Set([...parts, ...tokens, base])].filter(Boolean).slice(0, 4)
}

// 按时间定位歌词当前行：留 0.08 秒容差，首行之前返回 -1
export function lyricLineIndex(lines, time, offset = 0.08) {
  if (!Array.isArray(lines) || !lines.length) return -1
  let index = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].time > time + offset) break
    index = i
  }
  return index
}

// 酷我兜底：同名同歌手优先，其次只要求同名，都没有则返回 null
export function pickFallbackTrack(list, track) {
  if (!Array.isArray(list) || !list.length) return null
  const targetName = normalizeMatchText(track?.name)
  const targetSinger = normalizeMatchText(track?.singer)
  return (
    list.find(item => {
      if (normalizeMatchText(item.name) !== targetName) return false
      if (!targetSinger) return true
      const singer = normalizeMatchText(item.singer)
      return singer.includes(targetSinger) || targetSinger.includes(singer)
    }) ||
    list.find(item => normalizeMatchText(item.name) === targetName) ||
    null
  )
}
