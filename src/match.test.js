import test from 'node:test'
import assert from 'node:assert/strict'
import {
  biliMatchKeywords,
  cleanMatchName,
  intervalSeconds,
  isBadBiliTitle,
  lyricLineIndex,
  matchSearchSuggestion,
  normalizeMatchText,
  searchSuggestionScore,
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

test('scoreBiliCandidate 拒绝短歌名无歌手证据与时长未知', () => {
  const track = { name: '晴天', singer: '周杰伦', interval: '4:29' }
  assert.equal(
    scoreBiliCandidate(track, { name: '晴天', singer: '', interval: '4:30' }),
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

test('matchSearchSuggestion 支持中文与拼音联想', () => {
  // 中文包含匹配
  assert.equal(matchSearchSuggestion('周杰伦', '周杰'), true)
  // 全拼、首字母、歌名中间片段
  assert.equal(matchSearchSuggestion('周杰伦', 'zhoujielun'), true)
  assert.equal(matchSearchSuggestion('周杰伦', 'zjl'), true)
  assert.equal(matchSearchSuggestion('周杰伦', 'jielun'), true)
  assert.equal(matchSearchSuggestion('稻香', 'daoxiang'), true)
  assert.equal(matchSearchSuggestion('稻香', 'dx'), true)
  // 多音字歌名按上下文取音
  assert.equal(matchSearchSuggestion('求佛', 'qiufo'), true)
  assert.equal(matchSearchSuggestion('起风了', 'qifengle'), true)
  assert.equal(matchSearchSuggestion('死了都要爱', 'siledouyaoai'), true)
  // 括号里的 Live 不参与拼音首字母，避免误命中
  assert.equal(matchSearchSuggestion('起风了 (Live)', 'qifengle'), true)
  assert.equal(matchSearchSuggestion('自己 (Live)', 'zjl'), false)
  assert.equal(matchSearchSuggestion('自己', 'zj'), true)
  // 不相关输入不命中
  assert.equal(matchSearchSuggestion('稻香', 'xy'), false)
  assert.equal(matchSearchSuggestion('稻香', 'zhoujielun'), false)
  // 非中文词按普通包含匹配
  assert.equal(matchSearchSuggestion('Hello', 'hel'), true)
  assert.equal(matchSearchSuggestion('Hello', 'abc'), false)
  // 全拼完全一致的候选要排在只包含匹配的候选前面
  assert.ok(searchSuggestionScore('晴天', 'qingtian') < searchSuggestionScore('恨海情天', 'qingtian'))
  // 同为全拼一致时，原名更短的排前面
  assert.ok(searchSuggestionScore('起风了', 'qifengle') < searchSuggestionScore('起风了remix', 'qifengle'))
})
