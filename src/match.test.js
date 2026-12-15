import test from 'node:test'
import assert from 'node:assert/strict'
import {
  biliMatchKeywords,
  cleanMatchName,
  intervalSeconds,
  isBadBiliTitle,
  lyricLineIndex,
  normalizeMatchText,
  parseLrcText,
  pickFallbackTrack,
  primarySongName,
  scoreBiliCandidate,
  songNameVariants,
  splitSingers,
} from './match.js'

test('parseLrcText 解析时间轴并排序', () => {
  const text = [
    '[00:01.50]第一行',
    '[00:05.00][01:10.00]第二行',
    '[ar:某歌手]',
    '',
    '[00:03]第三行',
    '[00:02.5]<00:09.00>带内联标签',
  ].join('\n')
  assert.deepEqual(parseLrcText(text), [
    { time: 1.5, text: '第一行' },
    { time: 2.5, text: '带内联标签' },
    { time: 3, text: '第三行' },
    { time: 5, text: '第二行' },
    { time: 70, text: '第二行' },
  ])
})

test('parseLrcText 忽略无时间标签或空内容', () => {
  assert.deepEqual(parseLrcText('纯文本歌词'), [])
  assert.deepEqual(parseLrcText('[00:01.00]   '), [])
  assert.deepEqual(parseLrcText(''), [])
})

test('normalizeMatchText 去掉空格与标点', () => {
  assert.equal(normalizeMatchText('Hello-World (Live)！'), 'helloworldlive')
  assert.equal(normalizeMatchText('A[B]C'), 'abc')
  assert.equal(normalizeMatchText(null), '')
})

test('cleanMatchName 去掉括号版本后缀', () => {
  assert.equal(cleanMatchName('夜曲 (Live)'), '夜曲')
  assert.equal(cleanMatchName('（粤）红日'), '红日')
  assert.equal(cleanMatchName('普通歌名'), '普通歌名')
})

test('intervalSeconds 兼容 mm:ss 与纯秒数', () => {
  assert.equal(intervalSeconds('03:05'), 185)
  assert.equal(intervalSeconds('65'), 65)
  assert.equal(intervalSeconds('3:5'), 185)
  assert.equal(intervalSeconds('1:99'), 0)
  assert.equal(intervalSeconds(''), 0)
  assert.equal(intervalSeconds(null), 0)
})

test('isBadBiliTitle 识别伴奏、器乐与教学类标题', () => {
  assert.equal(isBadBiliTitle('周杰伦 晴天 钢琴版'), true)
  assert.equal(isBadBiliTitle('晴天 官方MV'), false)
  assert.equal(isBadBiliTitle('A调古琴曲'), true)
  assert.equal(isBadBiliTitle(''), false)
})

test('scoreBiliCandidate 优先精确匹配与歌手命中', () => {
  const track = { name: '晴天', singer: '周杰伦', interval: '4:29' }
  const hits = scoreBiliCandidate(track, {
    name: '周杰伦 晴天 官方MV',
    singer: '周杰伦',
    interval: '4:30',
    playCount: 1_000_000,
  })
  assert.ok(hits)
  assert.equal(hits.score, 106)

  const weak = scoreBiliCandidate(
    { name: '七里香', singer: '周杰伦', interval: '4:59' },
    {
      name: '七里香 翻唱',
      singer: '',
      interval: '4:58',
      playCount: 10,
    },
  )
  assert.ok(weak)
  assert.ok(weak.score < 80)
})

test('normalizeMatchText 统一繁简写法', () => {
  assert.equal(normalizeMatchText('周杰倫'), normalizeMatchText('周杰伦'))
  assert.equal(normalizeMatchText('後來'), normalizeMatchText('后来'))
  assert.equal(normalizeMatchText('陳奕迅'), normalizeMatchText('陈奕迅'))
})

test('scoreBiliCandidate 识别繁体写法的歌手', () => {
  // B 站标题常用港台写法，繁体歌手名也要能作为“歌手命中”的证据
  const track = { name: '晴天', singer: '周杰伦', interval: '4:29' }
  const hit = scoreBiliCandidate(track, {
    name: '周杰倫 晴天',
    singer: '周杰倫',
    interval: '4:30',
    playCount: 100_000,
  })
  assert.ok(hit)
  assert.equal(hit.score, 104)
})

test('scoreBiliCandidate 无歌手证据时时长窗口收紧到 10 秒', () => {
  // 用三字以上的歌名，避开「短歌名必须有歌手证据」那条更严的规则
  const track = { name: '最长的电影', singer: '周杰伦', interval: '4:29' }
  // 歌名一致、时长差 3 秒：仍然接受
  assert.ok(scoreBiliCandidate(track, { name: '最长的电影', singer: '', interval: '4:26' }))
  // 歌名一致、时长差 20 秒：同名不同歌的可能性高，直接拒绝
  assert.equal(
    scoreBiliCandidate(track, {
      name: '最长的电影',
      singer: '',
      interval: '4:09',
      playCount: 1_000_000,
    }),
    null,
  )
})

test('scoreBiliCandidate 合唱曲目按单个歌手识别', () => {
  // 曲目歌手是「周杰伦/杨瑞代」，B 站标题通常只写主唱
  const track = { name: '烟花易冷', singer: '周杰伦/杨瑞代', interval: '4:30' }
  const hit = scoreBiliCandidate(track, { name: '周杰伦 烟花易冷', interval: '4:30' })
  assert.ok(hit)
  // 歌名 50 + 歌手 24 + 时长 20，说明歌手证据被识别到
  assert.equal(hit.score, 94)
})

test('scoreBiliCandidate 过短的英文歌手片段不作为证据', () => {
  // AC/DC 拆成 AC、DC 后太短，容易误命中任何含这两个字母的标题
  const track = { name: 'Back In Black', singer: 'AC/DC', interval: '4:15' }
  const hit = scoreBiliCandidate(track, { name: 'Back In Black AC DC', interval: '4:15' })
  assert.ok(hit)
  // 只有歌名 50 + 时长 20，没有歌手分
  assert.equal(hit.score, 70)
})

test('isBadBiliTitle 曲目本身是现场版时放行现场标记', () => {
  assert.equal(isBadBiliTitle('七里香 现场版'), true)
  // 曲目自己就是 Live 版，对应的现场候选才可用
  assert.equal(isBadBiliTitle('七里香 现场版', '七里香 (Live)'), false)
  assert.equal(isBadBiliTitle('七里香 伴奏'), true)
  assert.equal(isBadBiliTitle('七里香 伴奏', '七里香 伴奏'), false)
})

test('scoreBiliCandidate 两字歌名在时长几乎一致时仍可匹配', () => {
  const item = {
    name: '在百万豪装录音棚大声听陈奕迅《十年》【Hi-res】',
    interval: '3:24',
    playCount: 900_000,
  }
  // 歌名只有两个字，歌手对不上，但时长差 1 秒：仍然采信
  assert.ok(
    scoreBiliCandidate({ name: '十年（live版）', singer: 'Neo妮妮', interval: '3:23' }, item),
  )
  // 时长差 26 秒时，短歌名没有歌手证据一律拒绝
  assert.equal(
    scoreBiliCandidate({ name: '十年（live版）', singer: 'Neo妮妮', interval: '3:50' }, item),
    null,
  )
})

test('primarySongName 剥离频道与节目后缀', () => {
  assert.equal(primarySongName('起风了 -CCTV-15音乐频道精彩音乐汇现场'), '起风了')
  // 纯数字歌名不能被误伤
  assert.equal(primarySongName('1-800-273-8255'), '1-800-273-8255')
})

test('scoreBiliCandidate 拒绝短歌名无歌手证据与时长未知', () => {
  const track = { name: '晴天', singer: '周杰伦', interval: '4:29' }
  // 两字歌名 + 时长差 41 秒：没有歌手证据不能采信
  assert.equal(
    scoreBiliCandidate(track, { name: '晴天', singer: '', interval: '5:10' }),
    null,
  )
  assert.equal(
    scoreBiliCandidate(track, { name: '周杰伦 晴天', singer: '周杰伦', interval: '' }),
    null,
  )
  assert.equal(
    scoreBiliCandidate(track, { name: '完全无关的视频', singer: '', interval: '4:30' }),
    null,
  )
})

test('scoreBiliCandidate 放宽模式接受时长未知但有歌手证据的结果', () => {
  const track = { name: '晴天', singer: '周杰伦', interval: '4:29' }
  const item = { name: '周杰伦 晴天', singer: '周杰伦', interval: '', playCount: 1000 }
  assert.equal(scoreBiliCandidate(track, item), null)
  const hit = scoreBiliCandidate(track, item, { relaxed: true })
  assert.ok(hit)
  assert.ok(hit.score >= 74)
})

test('scoreBiliCandidate 放宽模式仍拒绝时长未知且无歌手证据的结果', () => {
  const track = { name: '晴天', singer: '周杰伦', interval: '4:29' }
  // 同名但歌手不匹配、时长未知：即使放宽也不能只凭歌名放行
  assert.equal(
    scoreBiliCandidate(
      track,
      { name: '晴天', singer: '其他歌手', interval: '', playCount: 1_000_000 },
      { relaxed: true },
    ),
    null,
  )
})

test('scoreBiliCandidate 放宽模式仍拒绝时长差过大且无歌手证据的结果', () => {
  const track = { name: '最长的电影', singer: '周杰伦', interval: '4:29' }
  assert.equal(
    scoreBiliCandidate(
      track,
      { name: '最长的电影', singer: '', interval: '5:20', playCount: 1_000_000 },
      { relaxed: true },
    ),
    null,
  )
  // 歌名完全一致且有歌手证据时，允许 60 秒以内的现场/前奏差异
  const hit = scoreBiliCandidate(
    track,
    { name: '周杰伦 最长的电影', singer: '周杰伦', interval: '5:10', playCount: 1000 },
    { relaxed: true },
  )
  assert.ok(hit)
})

test('biliMatchKeywords 去掉画质与修饰词后拆分候选', () => {
  const words = biliMatchKeywords('【4K修复】周杰伦 - 晴天 官方MV 1080P')
  assert.ok(words.includes('周杰伦'))
  assert.ok(words.includes('晴天'))
  assert.ok(words.length <= 4)
  assert.ok(!words.some(word => /4k|mv|1080p|官方/i.test(word)))
})

test('biliMatchKeywords 处理书名号、空输入与候选上限', () => {
  assert.deepEqual(biliMatchKeywords('《夜曲》'), ['夜曲'])
  assert.deepEqual(biliMatchKeywords(''), [])
  assert.deepEqual(biliMatchKeywords(null), [])
  assert.equal(biliMatchKeywords('AAA BBB CCC DDD EEE FFF').length, 4)
})

test('lyricLineIndex 按时间与容差定位当前行', () => {
  const lines = [
    { time: 1, text: 'a' },
    { time: 3, text: 'b' },
    { time: 5, text: 'c' },
  ]
  assert.equal(lyricLineIndex(lines, 0), -1)
  // 离首行还差 0.1 秒，不应提前高亮
  assert.equal(lyricLineIndex(lines, 0.9), -1)
  // 进入 0.08 秒容差内即切到首行
  assert.equal(lyricLineIndex(lines, 0.95), 0)
  assert.equal(lyricLineIndex(lines, 3), 1)
  // 超过末行后停在最后一句
  assert.equal(lyricLineIndex(lines, 100), 2)
  assert.equal(lyricLineIndex([], 1), -1)
  assert.equal(lyricLineIndex(null, 1), -1)
})

test('pickFallbackTrack 优先同名同歌手，再退回同名', () => {
  const track = { name: '晴天', singer: '周杰伦' }
  const wrongSinger = { id: 1, name: '晴天', singer: '某翻唱' }
  const exact = { id: 2, name: '晴天', singer: '周杰伦' }
  assert.equal(pickFallbackTrack([wrongSinger, exact], track).id, 2)
  assert.equal(pickFallbackTrack([wrongSinger], track).id, 1)
  assert.equal(pickFallbackTrack([{ id: 3, name: '七里香', singer: '周杰伦' }], track), null)
  assert.equal(pickFallbackTrack([], track), null)
  assert.equal(pickFallbackTrack(null, track), null)
})

test('primarySongName 去掉影视主题曲副标题', () => {
  assert.equal(primarySongName('蜉蝣志-《凡人修仙传》电视剧问心曲'), '蜉蝣志')
  // 普通歌名和含连字符的数字歌名保持原样
  assert.equal(primarySongName('晴天 - 周杰伦'), '晴天 - 周杰伦')
  assert.equal(primarySongName('1-800-273-8255'), '1-800-273-8255')
})

test('isBadBiliTitle 过滤影视剪辑、混剪和鼓谱', () => {
  assert.equal(isBadBiliTitle('你我这凡人过客--《蜉蝣志》动画群像剪辑'), true)
  assert.equal(isBadBiliTitle('蜉蝣志《凡人修仙传》【石岩】动态鼓谱'), true)
  assert.equal(isBadBiliTitle('蜉蝣志 - 石岩'), false)
})

test('songNameVariants 覆盖常见歌名格式', () => {
  assert.deepEqual(songNameVariants('蜉蝣志-《凡人修仙传》电视剧问心曲', '石岩'), [
    '蜉蝣志',
    '蜉蝣志-《凡人修仙传》电视剧问心曲',
  ])
  assert.deepEqual(songNameVariants('晴天 feat. 袁咏琳', '周杰伦'), ['晴天', '晴天 feat. 袁咏琳'])
  assert.deepEqual(songNameVariants('晴天 - 周杰伦', '周杰伦'), ['晴天 - 周杰伦', '晴天'])
})

test('scoreBiliCandidate 能匹配带影视副标题的歌名', () => {
  const track = { name: '蜉蝣志-《凡人修仙传》电视剧问心曲', singer: '石岩', interval: '04:10' }
  const item = {
    songmid: 'BV1',
    name: '蜉蝣志 - 石岩',
    singer: '石岩',
    interval: '04:08',
    playCount: 10000,
  }
  const hit = scoreBiliCandidate(track, item)
  assert.ok(hit)
  assert.equal(hit.item.songmid, 'BV1')
})

test('splitSingers 拆分多歌手并去重', () => {
  assert.deepEqual(splitSingers('周杰伦/费玉清'), ['周杰伦', '费玉清'])
  assert.deepEqual(splitSingers('A & B'), ['A', 'B'])
  assert.deepEqual(splitSingers('周杰伦 feat. 费玉清'), ['周杰伦', '费玉清'])
  assert.deepEqual(splitSingers('周杰伦'), ['周杰伦'])
  assert.deepEqual(splitSingers('A/B/C'), ['A', 'B'])
  assert.deepEqual(splitSingers(''), [])
  assert.deepEqual(splitSingers(null), [])
})
