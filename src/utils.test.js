import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatTime,
  friendlyError,
  resolvedKey,
  guessTrackKey,
  sourceLabelOf,
  shuffleList,
  shuffleBySeed,
  daySeed,
  pickExt,
  downloadFileName,
  pickQuality,
  normalizeUrl,
  normalizeLyric,
  normalizeMusicUrl,
  pruneCache,
  createTtlCache,
  mergeLocalTracks,
  nextQueueIndex,
  nextSequentialIndex,
  normalizeStoredTrack,
  removeQueueItem,
  nextIndexAfterRemove,
  moveQueueItem,
  moveIndexAfterReorder,
  locateOrInsertTrack,
  serializeQueue,
  parseStoredQueue,
  saveJson,
  migrateStorage,
  STORAGE_VERSION,
} from './utils.js'

test('friendlyError 把常见网络错误归类成中文', () => {
  assert.equal(friendlyError('error sending request for url (https://a.com)'), '网络连接失败，请检查网络设置')
  assert.equal(friendlyError('dns error: failed to lookup address'), '网络连接失败，请检查网络或域名')
  assert.equal(friendlyError('Connection refused (os error 61)'), '连接被拒绝，服务可能未启动')
  assert.equal(friendlyError('tls handshake failed'), '安全连接失败，请检查网络环境')
  assert.equal(friendlyError('operation timed out'), '请求超时，请稍后重试')
  assert.equal(friendlyError('HTTP status 403'), '访问被拒绝（HTTP 403），可能需要登录或地址已失效')
  assert.equal(friendlyError('HTTP 503'), '服务暂时不可用（HTTP 503）')
  assert.equal(friendlyError(''), '操作失败')
  assert.equal(friendlyError('', '搜索失败'), '搜索失败')
  // 已经是中文的错误原样保留
  assert.equal(friendlyError('导入本地音乐失败'), '导入本地音乐失败')
  // 未归类的长文本截断，避免撑破界面
  assert.equal(friendlyError('x'.repeat(200)).length, 161)
})

test('formatTime 处理正常与异常输入', () => {
  assert.equal(formatTime(0), '0:00')
  assert.equal(formatTime(5.9), '0:05')
  assert.equal(formatTime(65), '1:05')
  assert.equal(formatTime(3599), '59:59')
  assert.equal(formatTime(-1), '0:00')
  assert.equal(formatTime(Number.NaN), '0:00')
  assert.equal(formatTime(Number.POSITIVE_INFINITY), '0:00')
})

test('resolvedKey / guessTrackKey 生成稳定键', () => {
  assert.equal(resolvedKey({ source: 'kw', id: '123' }), 'kw:123')
  assert.equal(resolvedKey(null), 'kw:')
  assert.equal(guessTrackKey({ source: 'bili', id: 'abc' }), 'bili:abc')
  assert.equal(guessTrackKey(undefined), ':')
})

test('sourceLabelOf 收敛播放来源', () => {
  assert.equal(sourceLabelOf('B站备用源'), 'B站')
  assert.equal(sourceLabelOf('本地文件'), '本地')
  assert.equal(sourceLabelOf('酷我直链'), '酷我')
  assert.equal(sourceLabelOf('音源 星海'), 'LX')
  assert.equal(sourceLabelOf(''), '')
  assert.equal(sourceLabelOf('未知来源'), '')
})

test('shuffleList 返回打乱后的新数组且不修改原数组', () => {
  const source = [1, 2, 3, 4, 5]
  const result = shuffleList(source)
  assert.notEqual(result, source)
  assert.deepEqual(source, [1, 2, 3, 4, 5])
  assert.deepEqual(result.slice().sort(), [1, 2, 3, 4, 5])
})

test('shuffleBySeed 同种子结果稳定且不打乱原数组', () => {
  const source = [1, 2, 3, 4, 5, 6, 7, 8]
  const first = shuffleBySeed(source, 20261216)
  assert.deepEqual(shuffleBySeed(source, 20261216), first)
  assert.deepEqual(source, [1, 2, 3, 4, 5, 6, 7, 8])
  assert.deepEqual(first.slice().sort((a, b) => a - b), source)
  // 换一天通常会得到不同顺序
  assert.notDeepEqual(shuffleBySeed(source, 20261217), first)
})

test('daySeed 按本地年月日生成整数', () => {
  assert.equal(daySeed(new Date(2026, 11, 16)), 20261216)
  assert.equal(daySeed(new Date(2027, 0, 1)), 20270101)
})

test('pickExt 按来源和链接推断扩展名', () => {
  assert.equal(pickExt({ source: 'bili' }, 'https://example.com/a'), '.m4a')
  assert.equal(pickExt({ source: 'kw' }, 'https://example.com/stream?id=1'), '.m4a')
  assert.equal(pickExt({ source: 'kw' }, 'https://example.com/a.flac?token=1'), '.flac')
  assert.equal(pickExt({ source: 'kw' }, 'https://example.com/a.M4A'), '.m4a')
  assert.equal(pickExt({ source: 'kw' }, 'https://example.com/a.mp3'), '.mp3')
  assert.equal(pickExt({}, ''), '.mp3')
})

test('downloadFileName 拼接歌名、歌手与扩展名', () => {
  assert.equal(
    downloadFileName({ name: '晴天', singer: '周杰伦', source: 'kw' }, 'https://a/1.flac'),
    '晴天 - 周杰伦.flac',
  )
})

test('downloadFileName 清理 Windows 非法字符和结尾空格', () => {
  assert.equal(
    downloadFileName({ name: 'A/B:C*D?', singer: '歌手 ', source: 'kw' }, 'https://a/1.mp3'),
    'A_B_C_D_ - 歌手.mp3',
  )
})

test('mergeLocalTracks 按路径去重并标记来源', () => {
  const existing = [{ path: '/a.mp3', name: 'A' }]
  const loaded = [
    { path: '/a.mp3', name: 'A重复' },
    { path: '/b.flac', name: 'B' },
    { path: '/b.flac', name: 'B重复' },
    { name: '无路径' },
  ]
  const merged = mergeLocalTracks(existing, loaded)
  assert.deepEqual(merged, [
    { path: '/a.mp3', name: 'A' },
    { path: '/b.flac', name: 'B', source: 'local' },
  ])
  assert.equal(existing.length, 1)
})

test('pickQuality 按支持档位从高到低选择', () => {
  assert.equal(pickQuality({ types: [{ type: '128k' }] }), '128k')
  // 固定使用 320k，不请求 FLAC（WKWebView 的 FLAC seek 不准）
  assert.equal(pickQuality({ types: [{ kind: 'flac' }, { type: '320k' }] }), '320k')
  assert.equal(pickQuality({ types: [{ type: 'flac24bit' }] }), '128k')
  assert.equal(pickQuality({ source: 'kw' }), '128k')
})

test('normalizeUrl 只放行 http/https', () => {
  assert.equal(normalizeUrl('https://a.com/1.jpg'), 'https://a.com/1.jpg')
  assert.equal(normalizeUrl('ftp://a.com/1.jpg'), '')
  assert.equal(normalizeUrl({ pic: 'https://p.com/a.jpg' }), 'https://p.com/a.jpg')
  assert.equal(normalizeUrl({ data: 'https://d.com/a.jpg' }), 'https://d.com/a.jpg')
  assert.equal(normalizeUrl({ url: 'http://u.com/a.jpg', cover: 'x' }), 'http://u.com/a.jpg')
  assert.equal(normalizeUrl({ url: 'javascript:alert(1)' }), '')
  assert.equal(normalizeUrl(null), '')
})

test('normalizeLyric 兼容字符串与对象', () => {
  assert.equal(normalizeLyric('abc'), 'abc')
  assert.equal(normalizeLyric({ lyric: 'lrc' }), 'lrc')
  assert.equal(normalizeLyric({ lyric: 1 }), '')
  assert.equal(normalizeLyric(null), '')
})

test('normalizeMusicUrl 统一取流结果', () => {
  assert.deepEqual(normalizeMusicUrl('https://a.com/1.mp3'), {
    url: 'https://a.com/1.mp3',
    quality: '',
  })
  assert.deepEqual(normalizeMusicUrl('file:///tmp/a.mp3'), { url: '', quality: '' })
  assert.deepEqual(normalizeMusicUrl({ url: 'https://a.com/1.mp3', quality: 'flac' }), {
    url: 'https://a.com/1.mp3',
    quality: 'flac',
  })
  assert.deepEqual(normalizeMusicUrl({}), { url: '', quality: '' })
})

test('pruneCache 按写入顺序淘汰并保留指定键', () => {
  const object = { a: 1, b: 2, c: 3, d: 4, e: 5 }
  pruneCache(object, 3)
  assert.deepEqual(Object.keys(object), ['c', 'd', 'e'])

  const kept = { a: 1, b: 2, c: 3, d: 4 }
  pruneCache(kept, 2, ['a'])
  assert.deepEqual(Object.keys(kept), ['a', 'd'])

  const small = { a: 1 }
  pruneCache(small, 3)
  assert.deepEqual(small, { a: 1 })
})

test('createTtlCache 遵守容量上限与 TTL', () => {
  const cache = createTtlCache(60_000, 2)
  cache.set('a', 1)
  cache.set('b', 2)
  assert.equal(cache.get('a'), 1)
  cache.set('c', 3)
  assert.equal(cache.get('a'), undefined)
  assert.equal(cache.get('b'), 2)
  assert.equal(cache.get('c'), 3)

  const expired = createTtlCache(-1, 5)
  expired.set('x', 1)
  assert.equal(expired.get('x'), undefined)
})

test('nextQueueIndex 循环推进并处理空列表', () => {
  assert.equal(nextQueueIndex(0, 1, 3), 1)
  assert.equal(nextQueueIndex(2, 1, 3), 0)
  assert.equal(nextQueueIndex(0, -1, 3), 2)
  assert.equal(nextQueueIndex(5, 2, 3), 1)
  assert.equal(nextQueueIndex(0, 1, 0), -1)
})

test('nextSequentialIndex 到末尾返回 -1 而不是循环', () => {
  assert.equal(nextSequentialIndex(0, 3), 1)
  assert.equal(nextSequentialIndex(1, 3), 2)
  assert.equal(nextSequentialIndex(2, 3), -1)
  assert.equal(nextSequentialIndex(-1, 3), 0)
  assert.equal(nextSequentialIndex(-1, 0), -1)
})

test('normalizeStoredTrack 只接受带 id 的对象', () => {
  assert.deepEqual(normalizeStoredTrack({ id: 'a', name: 'A' }), { id: 'a', name: 'A' })
  assert.equal(normalizeStoredTrack({ name: '无 id' }), null)
  assert.equal(normalizeStoredTrack('a'), null)
  assert.equal(normalizeStoredTrack(null), null)
  assert.equal(normalizeStoredTrack([]), null)
})

test('removeQueueItem 返回新数组且不修改原数组', () => {
  const source = ['a', 'b', 'c']
  assert.deepEqual(removeQueueItem(source, 1), ['a', 'c'])
  assert.deepEqual(source, ['a', 'b', 'c'])
  assert.deepEqual(removeQueueItem(source, 0), ['b', 'c'])
  assert.deepEqual(removeQueueItem(source, 2), ['a', 'b'])
  // 非法输入做浅拷贝，不抛错
  assert.deepEqual(removeQueueItem(source, 9), ['a', 'b', 'c'])
  assert.deepEqual(removeQueueItem(source, -1), ['a', 'b', 'c'])
  assert.deepEqual(removeQueueItem(null, 0), [])
  assert.deepEqual(removeQueueItem(source, 1.5), ['a', 'b', 'c'])
})

test('nextIndexAfterRemove 移除前后项与当前项的下标修正', () => {
  // 移除当前曲前的项：下标整体前移
  assert.equal(nextIndexAfterRemove(2, 0, 3), 1)
  // 移除当前曲后的项：下标不变
  assert.equal(nextIndexAfterRemove(1, 2, 3), 1)
  // 移除当前曲：播同下标的下一首
  assert.equal(nextIndexAfterRemove(1, 1, 3), 1)
  // 移除末项（当前曲）：回到上一首
  assert.equal(nextIndexAfterRemove(2, 2, 2), 1)
  // 队列清空 / 无当前曲
  assert.equal(nextIndexAfterRemove(0, 0, 0), -1)
  assert.equal(nextIndexAfterRemove(-1, 0, 2), -1)
})

test('moveQueueItem 上移下移并处理边界', () => {
  const source = ['a', 'b', 'c', 'd']
  assert.deepEqual(moveQueueItem(source, 1, 0), ['b', 'a', 'c', 'd'])
  assert.deepEqual(moveQueueItem(source, 1, 3), ['a', 'c', 'd', 'b'])
  assert.deepEqual(source, ['a', 'b', 'c', 'd'])
  // 越界或原地移动只返回副本
  assert.deepEqual(moveQueueItem(source, 0, -1), ['a', 'b', 'c', 'd'])
  assert.deepEqual(moveQueueItem(source, 0, 9), ['a', 'b', 'c', 'd'])
  assert.deepEqual(moveQueueItem(source, 2, 2), ['a', 'b', 'c', 'd'])
  assert.deepEqual(moveQueueItem(null, 0, 1), [])
})

test('moveIndexAfterReorder 排序后仍指向同一首歌', () => {
  // 当前曲被移动
  assert.equal(moveIndexAfterReorder(2, 2, 0), 0)
  assert.equal(moveIndexAfterReorder(0, 0, 3), 3)
  // 其他歌曲越过当前曲
  assert.equal(moveIndexAfterReorder(2, 0, 3), 1)
  assert.equal(moveIndexAfterReorder(0, 2, 0), 1)
  assert.equal(moveIndexAfterReorder(1, 3, 1), 2)
  // 没有当前曲、原地移动
  assert.equal(moveIndexAfterReorder(-1, 0, 2), -1)
  assert.equal(moveIndexAfterReorder(1, 1, 1), 1)
})

test('locateOrInsertTrack 单曲播放插到当前曲之后', () => {
  const a = { id: 'a' }
  const b = { id: 'b' }

  // 空队列：作为第一首
  const empty = locateOrInsertTrack([], a, -1)
  assert.deepEqual(empty.list.map(track => track.id), ['a'])
  assert.equal(empty.index, 0)

  // 已在队列中：直接复用原列表并返回下标
  const source = [a, b]
  const hit = locateOrInsertTrack(source, b, 0)
  assert.equal(hit.list, source)
  assert.equal(hit.index, 1)

  // 不在队列中：插到当前曲之后，原数组保持不变
  const added = locateOrInsertTrack(source, { id: 'c' }, 0)
  assert.deepEqual(added.list.map(track => track.id), ['a', 'c', 'b'])
  assert.equal(added.index, 1)
  assert.deepEqual(source.map(track => track.id), ['a', 'b'])

  // 没有当前曲但队列非空：插到头部
  const head = locateOrInsertTrack(source, { id: 'c' }, -1)
  assert.deepEqual(head.list.map(track => track.id), ['c', 'a', 'b'])
  assert.equal(head.index, 0)

  // 非法歌曲不进入队列
  assert.equal(locateOrInsertTrack(source, null, 0).index, -1)
})

test('serializeQueue 过滤非法条目并校正当前下标', () => {
  const list = [
    { id: 'a', name: 'A' },
    { name: '没有 id' },
    { id: 'b', name: 'B' },
  ]
  const saved = serializeQueue(list, 2, 12.5)
  assert.deepEqual(saved.list.map(track => track.id), ['a', 'b'])
  assert.equal(saved.currentIndex, 1)
  assert.equal(saved.currentTime, 12.5)
  assert.equal(serializeQueue(list, 0, Number.NaN).currentTime, 0)
})

test('serializeQueue 超长队列保留当前曲附近的窗口', () => {
  const list = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}` }))
  // 当前曲靠后：窗口以当前曲结尾
  const tail = serializeQueue(list, 9, 0, 4)
  assert.deepEqual(tail.list.map(track => track.id), ['t6', 't7', 't8', 't9'])
  assert.equal(tail.currentIndex, 3)
  // 当前曲靠前：从头截取
  const head = serializeQueue(list, 1, 0, 4)
  assert.deepEqual(head.list.map(track => track.id), ['t0', 't1', 't2', 't3'])
  assert.equal(head.currentIndex, 1)
  // 没有当前曲时下标保持 -1
  const none = serializeQueue(list, -1, 0, 4)
  assert.deepEqual(none.list.map(track => track.id), ['t0', 't1', 't2', 't3'])
  assert.equal(none.currentIndex, -1)
})

test('parseStoredQueue 容错非法 JSON、非法条目与越界下标', () => {
  assert.equal(parseStoredQueue('不是 json'), null)
  assert.equal(parseStoredQueue(null), null)
  assert.equal(parseStoredQueue('[]'), null)
  assert.equal(parseStoredQueue('{"list":[]}'), null)
  assert.equal(parseStoredQueue('{"list":[{"name":"没有 id"}]}'), null)

  const parsed = parseStoredQueue(
    JSON.stringify({
      list: [{ id: 'a' }, { name: '没有 id' }, { id: 'b' }],
      currentIndex: 99,
      currentTime: 'bad',
    }),
  )
  assert.deepEqual(parsed.list.map(track => track.id), ['a', 'b'])
  assert.equal(parsed.currentIndex, 0)
  assert.equal(parsed.currentTime, 0)

  // 旧数据中的重复项按 source:id 去重
  const deduped = parseStoredQueue(
    JSON.stringify({
      list: [{ id: 'a' }, { id: 'a' }, { id: 'b' }],
      currentIndex: 2,
    }),
  )
  assert.deepEqual(deduped.list.map(track => track.id), ['a', 'b'])
  assert.equal(deduped.currentIndex, 1)
})

test('parseStoredQueue 超长旧数据按当前曲截取窗口', () => {
  const list = Array.from({ length: 10 }, (_, i) => ({ id: `t${i}` }))
  const parsed = parseStoredQueue(JSON.stringify({ list, currentIndex: 9, currentTime: 30 }), 4)
  assert.deepEqual(parsed.list.map(track => track.id), ['t6', 't7', 't8', 't9'])
  assert.equal(parsed.currentIndex, 3)
  assert.equal(parsed.currentTime, 30)
})

test('serializeQueue 与 parseStoredQueue 往返保持当前曲和进度', () => {
  const list = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const saved = serializeQueue(list, 1, 42.5)
  const parsed = parseStoredQueue(JSON.stringify(saved))
  assert.deepEqual(parsed.list.map(track => track.id), ['a', 'b', 'c'])
  assert.equal(parsed.currentIndex, 1)
  assert.equal(parsed.currentTime, 42.5)
})

test('saveJson 正常写入，序列化失败时广播事件', () => {
  const originalWindow = globalThis.window
  const originalStorage = globalThis.localStorage
  const events = []
  let stored = ''
  globalThis.window = { dispatchEvent: event => events.push(event) }
  globalThis.localStorage = { setItem: (_key, value) => { stored = value } }
  try {
    assert.equal(saveJson('test-key', { a: 1 }), true)
    assert.equal(stored, '{"a":1}')
    // BigInt 无法被 JSON 序列化，应返回 false 并通知界面
    assert.equal(saveJson('test-key', { a: 1n }), false)
    assert.equal(events.length, 1)
    assert.equal(events[0].type, 'storage-write-failed')
  } finally {
    globalThis.window = originalWindow
    globalThis.localStorage = originalStorage
  }
})

test('saveJson 写入抛错时返回 false', () => {
  const originalWindow = globalThis.window
  const originalStorage = globalThis.localStorage
  const events = []
  globalThis.window = { dispatchEvent: event => events.push(event) }
  globalThis.localStorage = { setItem: () => { throw new Error('quota') } }
  try {
    assert.equal(saveJson('test-key', { a: 1 }), false)
    assert.equal(events.length, 1)
  } finally {
    globalThis.window = originalWindow
    globalThis.localStorage = originalStorage
  }
})

test('migrateStorage 首次运行写入当前版本，重复执行保持幂等', () => {
  const originalStorage = globalThis.localStorage
  const store = new Map()
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
  }
  try {
    migrateStorage()
    assert.equal(store.get('any-music-storage-version'), String(STORAGE_VERSION))
    migrateStorage()
    assert.equal(store.get('any-music-storage-version'), String(STORAGE_VERSION))
  } finally {
    globalThis.localStorage = originalStorage
  }
})
