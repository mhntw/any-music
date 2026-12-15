// 歌词解析与 B 站匹配的纯函数，独立于界面，便于单独验证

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

// 常用繁体字 → 简体字对照，只收录歌名/歌手名里高频出现的字。
// B 站标题常用繁体或港台写法（周杰倫 / 周杰伦），不归一就会被判成不同歌手，
// 从而丢掉「歌手命中」这条重要证据；收录常用字即可，不引入完整字典
const TRAD_TO_SIMP = {
  愛: '爱', 礙: '碍', 罷: '罢', 擺: '摆', 敗: '败', 辦: '办', 幫: '帮', 寶: '宝',
  報: '报', 備: '备', 貝: '贝', 筆: '笔', 畢: '毕', 邊: '边', 變: '变', 標: '标',
  別: '别', 賓: '宾', 補: '补', 慘: '惨', 燦: '灿', 蒼: '苍', 層: '层', 產: '产',
  長: '长', 場: '场', 嘗: '尝', 車: '车', 塵: '尘', 陳: '陈', 稱: '称', 誠: '诚',
  遲: '迟', 處: '处', 傳: '传', 創: '创', 純: '纯', 詞: '词', 從: '从', 錯: '错',
  達: '达', 帶: '带', 單: '单', 擔: '担', 膽: '胆', 當: '当', 檔: '档', 島: '岛',
  導: '导', 燈: '灯', 鄧: '邓', 敵: '敌', 點: '点', 電: '电', 調: '调', 東: '东',
  動: '动', 鬥: '斗', 獨: '独', 斷: '断', 對: '对', 隊: '队', 爾: '尔', 發: '发',
  髮: '发', 範: '范', 飛: '飞', 費: '费', 風: '风', 鳳: '凤', 復: '复', 該: '该',
  蓋: '盖', 趕: '赶', 剛: '刚', 崗: '岗', 個: '个', 給: '给', 關: '关', 觀: '观',
  廣: '广', 歸: '归', 國: '国', 過: '过', 還: '还', 漢: '汉', 號: '号', 後: '后',
  華: '华', 畫: '画', 話: '话', 壞: '坏', 歡: '欢', 環: '环', 換: '换', 黃: '黄',
  會: '会', 揮: '挥', 毀: '毁', 渾: '浑', 獲: '获', 積: '积', 機: '机', 雞: '鸡',
  極: '极', 幾: '几', 計: '计', 記: '记', 紀: '纪', 際: '际', 繼: '继', 價: '价',
  間: '间', 檢: '检', 簡: '简', 見: '见', 劍: '剑', 漸: '渐', 將: '将', 獎: '奖',
  講: '讲', 較: '较', 節: '节', 結: '结', 誡: '诫', 緊: '紧', 進: '进', 經: '经',
  驚: '惊', 靜: '静', 鏡: '镜', 舊: '旧', 劇: '剧', 據: '据', 覺: '觉', 絕: '绝',
  開: '开', 顆: '颗', 課: '课', 墾: '垦', 庫: '库', 塊: '块', 寬: '宽',
  況: '况', 來: '来', 藍: '蓝', 覽: '览', 勞: '劳', 樂: '乐', 淚: '泪',
  離: '离', 裡: '里', 裏: '里', 禮: '礼', 麗: '丽', 歷: '历', 連: '连', 聯: '联',
  戀: '恋', 練: '练', 糧: '粮', 諒: '谅', 療: '疗', 臨: '临', 靈: '灵', 領: '领',
  劉: '刘', 龍: '龙', 樓: '楼', 錄: '录', 陸: '陆', 亂: '乱', 倫: '伦', 論: '论',
  羅: '罗', 馬: '马', 麼: '么', 沒: '没', 夢: '梦', 謎: '谜', 麵: '面', 滅: '灭',
  鳴: '鸣', 納: '纳', 難: '难', 腦: '脑', 內: '内', 擬: '拟', 鳥: '鸟',
  寧: '宁', 紐: '纽', 農: '农', 諾: '诺', 歐: '欧', 盤: '盘', 龐: '庞', 賠: '赔',
  飄: '飘', 頻: '频', 憑: '凭', 樸: '朴', 齊: '齐', 騎: '骑', 豈: '岂', 氣: '气',
  牽: '牵', 簽: '签', 錢: '钱', 淺: '浅', 牆: '墙', 橋: '桥', 親: '亲', 輕: '轻',
  傾: '倾', 請: '请', 慶: '庆', 窮: '穷', 區: '区', 驅: '驱', 權: '权', 卻: '却',
  確: '确', 讓: '让', 擾: '扰', 熱: '热', 認: '认', 榮: '荣', 軟: '软', 灑: '洒',
  賽: '赛', 傘: '伞', 喪: '丧', 掃: '扫', 殺: '杀', 曬: '晒', 閃: '闪', 傷: '伤',
  賞: '赏', 燒: '烧', 設: '设', 誰: '谁', 聲: '声', 勝: '胜', 師: '师',
  詩: '诗', 時: '时', 識: '识', 實: '实', 駛: '驶', 勢: '势', 適: '适', 釋: '释',
  壽: '寿', 書: '书', 屬: '属', 樹: '树', 數: '数', 雙: '双', 絲: '丝',
  鬆: '松', 蘇: '苏', 訴: '诉', 隨: '随', 歲: '岁', 孫: '孙', 損: '损', 鎖: '锁',
  態: '态', 談: '谈', 嘆: '叹', 湯: '汤', 燙: '烫', 濤: '涛', 騰: '腾', 題: '题',
  體: '体', 條: '条', 鐵: '铁', 聽: '听', 廳: '厅', 頭: '头', 圖: '图', 團: '团',
  灣: '湾', 萬: '万', 網: '网', 為: '为', 圍: '围', 偉: '伟', 衛: '卫', 溫: '温',
  聞: '闻', 問: '问', 穩: '稳', 務: '务', 霧: '雾', 誤: '误', 習: '习', 戲: '戏',
  細: '细', 蝦: '虾', 嚇: '吓', 鮮: '鲜', 現: '现', 線: '线', 憲: '宪', 鄉: '乡',
  響: '响', 項: '项', 蕭: '萧', 銷: '销', 曉: '晓', 寫: '写', 謝: '谢', 興: '兴',
  選: '选', 學: '学', 尋: '寻', 訊: '讯', 壓: '压', 亞: '亚', 煙: '烟', 顏: '颜',
  嚴: '严', 艷: '艳', 驗: '验', 陽: '阳', 樣: '样', 藥: '药', 爺: '爷', 葉: '叶',
  醫: '医', 儀: '仪', 遺: '遗', 義: '义', 議: '议', 藝: '艺', 譯: '译', 陰: '阴',
  銀: '银', 飲: '饮', 隱: '隐', 應: '应', 擁: '拥', 營: '营', 贏: '赢',
  優: '优', 憂: '忧', 猶: '犹', 魚: '鱼', 餘: '余', 與: '与', 語: '语', 預: '预',
  園: '园', 圓: '圆', 遠: '远', 願: '愿', 約: '约', 雲: '云', 運: '运', 雜: '杂',
  災: '灾', 讚: '赞', 臟: '脏', 擇: '择', 澤: '泽', 戰: '战', 張: '张', 帳: '帐',
  這: '这', 針: '针', 偵: '侦', 陣: '阵', 爭: '争', 鄭: '郑', 證: '证', 織: '织',
  執: '执', 紙: '纸', 隻: '只', 誌: '志', 鐘: '钟', 終: '终', 種: '种', 眾: '众',
  週: '周', 豬: '猪', 燭: '烛', 築: '筑', 莊: '庄', 裝: '装', 壯: '壮',
  準: '准', 濁: '浊', 資: '资', 蹤: '踪', 總: '总', 縱: '纵', 組: '组',
}
const TRAD_RE = new RegExp(`[${Object.keys(TRAD_TO_SIMP).join('')}]`, 'g')

// 繁简归一只用于匹配对比，界面展示始终用原文
function toSimplified(text) {
  return text.replace(TRAD_RE, ch => TRAD_TO_SIMP[ch] || ch)
}

export function normalizeMatchText(value) {
  return toSimplified(String(value || ''))
    .toLowerCase()
    .replace(/[\s\-_（）()【】[\].、,，!！?？'"·]/g, '')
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
    /《|主题曲|片头曲|片尾曲|插曲|推广曲|宣传曲|人物曲|角色曲|问心曲|电视剧|电影|动画|纪录片|原声|OST/i.test(rest) ||
    // 「歌名 - CCTV-15音乐频道现场」这类节目后缀同样不是歌名的一部分
    /频道|CCTV|音乐汇|演唱会|音乐会|音乐节|春晚|晚会|节目|现场|表演|舞台|颁奖/i.test(rest)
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

// 过短的歌手片段容易误命中（如 AC/DC 拆出的 AC），中文两字、英文三字起才作为证据
function usableSingerKey(key) {
  if (!key) return false
  return /^[a-z0-9]+$/.test(key) ? key.length >= 3 : [...key].length >= 2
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
// 曲目自身的现场版标记：英文 Live 与中文「现场」需要互相识别
const OWN_LIVE = /live|现场|演唱会|concert/i
export function isBadBiliTitle(title, ownContext = '') {
  const text = String(title || '')
  const bad = text.match(BILI_BAD_TITLE)
  if (bad) {
    const own = String(ownContext || '')
    // 曲目本身就是现场版/伴奏版时，对应标记不再作为排除依据
    const sameVersion =
      own.includes(bad[0]) || (OWN_LIVE.test(own) && /现场|演唱会/.test(bad[0]))
    if (!sameVersion) return true
  }
  return BILI_BAD_TONE.test(text)
}

// B 站候选打分：歌名 50 / 歌手 24 / 时长 20 / 播放量 10 / 官方 2
// options.relaxed 只在严格匹配完全失败后启用：放低相似度和时长要求，
// 但仍要求歌手命中或歌名完全一致，避免为了“能播”而配错歌。
export function scoreBiliCandidate(track, item, options = {}) {
  const relaxed = options?.relaxed === true
  const itemName = normalizeMatchText(cleanMatchName(item.name))
  if (!itemName) return null

  // 合唱曲目的歌手可能是「周杰伦/杨瑞代」，而 B 站标题通常只写主唱：
  // 逐个比对，任一命中就算歌手证据
  const candidateText = normalizeMatchText(`${item.singer} ${item.name}`)
  const singerHit = splitSingers(track?.singer)
    .map(singer => normalizeMatchText(singer))
    .filter(usableSingerKey)
    .some(singer => candidateText.includes(singer))

  // 对每个歌名变体分别算匹配度，取最接近的一个
  const keys = songNameVariants(track?.name, track?.singer)
    .map(value => normalizeMatchText(cleanMatchName(value)))
    .filter(Boolean)
  // 两字歌名（如《十年》）同名不同歌太多，默认要求歌手证据；
  // 但时长几乎相同时仍可采信，否则这类歌永远匹配不上
  const target = intervalSeconds(track?.interval)
  const seconds = intervalSeconds(item.interval)
  const delta = target && seconds ? Math.abs(seconds - target) : -1
  const tightDuration = delta >= 0 && delta <= 2
  let best = null
  for (const key of keys) {
    if (key.length <= 2 && !singerHit && !tightDuration) continue
    const exact = itemName.includes(key)
    // 有歌手证据时放宽相似度，容忍同音字和错字
    const similarity = exact ? 1 : biliSimilarity(key, itemName)
    const threshold = singerHit ? (relaxed ? 0.55 : 0.65) : relaxed ? 0.7 : 0.8
    if (!exact && similarity < threshold) continue
    if (!best || similarity > best.similarity) best = { key, exact, similarity }
  }
  if (!best) return null
  // 放宽匹配不能只靠模糊歌名，否则同名不同歌会被误配
  if (relaxed && !singerHit && !best.exact) return null

  let durationScore = 0
  if (target) {
    if (!seconds) {
      // 时长未知（如多 P 合集）无法验证；严格模式放弃，
      // 放宽模式也必须至少有歌手证据，不能只凭同名就放行
      if (!relaxed || !singerHit) return null
    } else {
      if (delta <= 3) durationScore = 20
      else if (delta <= 8) durationScore = 14
      else if (delta <= 15) durationScore = 8
      else if (delta <= 30) durationScore = 3
      else if (relaxed && delta <= 60 && best.exact && singerHit) durationScore = 0
      else return null
      // 没有歌手证据时只靠歌名，同名不同歌（翻唱版、同名曲）最容易借着
      // 十几二十秒的时长差蒙混过关，这类候选把窗口收紧到 10 秒
      if (!singerHit && delta > 10) return null
    }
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
