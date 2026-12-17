import test from 'node:test'
import assert from 'node:assert/strict'
import { artistKeysOf, mergeFillQueue, mixQueueGroups, shouldCountSkip } from './utils.js'
import { normalizeMatchText } from './match.js'

const track = (id, singer = '周杰伦', album = '') => ({
  id: String(id),
  name: `歌${id}`,
  singer,
  album,
  source: 'kw',
})

// 混排按组消费候选，组对象会被就地修改，每个用例都新建
const group = (tracks, max = Infinity) => ({ tracks, max, used: 0 })

test('artistKeysOf 拆分合唱歌手并规范化', () => {
  assert.deepEqual(artistKeysOf({ singer: '周杰伦/费玉清' }), [
    normalizeMatchText('周杰伦'),
    normalizeMatchText('费玉清'),
  ])
  assert.deepEqual(artistKeysOf({ singer: '' }), [])
  assert.deepEqual(artistKeysOf(null), [])
})

test('mixQueueGroups 不超过单组配额', () => {
  const tracks = [track(1, 'A'), track(2, 'B'), track(3, 'C')]
  const queue = mixQueueGroups([group(tracks, 2)], 10)
  assert.deepEqual(queue.map(item => item.id), ['1', '2'])
})

test('mixQueueGroups 同一歌手最多 2 首', () => {
  // 两组交替，让同歌手的候选隔着另一位歌手出现，避免被相邻规则拦下
  const first = [track(1, 'A'), track(2, 'A'), track(3, 'A')]
  const second = [track(4, 'B'), track(5, 'B')]
  const queue = mixQueueGroups([group(first), group(second)], 10)
  assert.equal(queue.filter(item => item.singer === 'A').length, 2)
})

test('mixQueueGroups 相邻两首不放同一位歌手', () => {
  const queue = mixQueueGroups([group([track(1, 'A')]), group([track(2, 'A')])], 10)
  assert.deepEqual(queue.map(item => item.id), ['1'])
})

test('mixQueueGroups 同一张专辑最多 1 首', () => {
  const tracks = [track(1, 'A', '专辑X'), track(2, 'B', '专辑X')]
  const queue = mixQueueGroups([group(tracks)], 10)
  assert.deepEqual(queue.map(item => item.id), ['1'])
})

test('mixQueueGroups 被跳过的歌手每批只留 1 首', () => {
  const soft = new Set([normalizeMatchText('A')])
  const tracks = [track(1, 'A'), track(2, 'B'), track(3, 'A')]
  // 第二位歌手把相邻位置隔开，确保第二首 A 是被 cap 挡掉而不是相邻规则
  const queue = mixQueueGroups([group(tracks)], 10, { soft })
  assert.deepEqual(queue.map(item => item.id), ['1', '2'])
})

test('mixQueueGroups 常听的歌手放宽到 3 首', () => {
  const boost = new Set([normalizeMatchText('A')])
  const tracks = [track(1, 'A'), track(2, 'A'), track(3, 'A')]
  const queue = mixQueueGroups([group(tracks), group([track(4, 'B'), track(5, 'B')])], 10, { boost })
  assert.equal(queue.filter(item => item.singer === 'A').length, 3)
})

test('mixQueueGroups 不超过总长度且保持组间交替', () => {
  const first = [track(1, 'A'), track(2, 'C')]
  const second = [track(3, 'B'), track(4, 'D')]
  const queue = mixQueueGroups([group(first), group(second)], 3)
  assert.deepEqual(queue.map(item => item.id), ['1', '3', '2'])
})

test('mergeFillQueue 未超出保留长度时当前曲位置不变', () => {
  const list = Array.from({ length: 10 }, (_, i) => track(i))
  const result = mergeFillQueue(list, [track(100), track(101)], 5, 20)
  assert.equal(result.list.length, 12)
  assert.equal(result.index, 5)
  assert.equal(result.list[result.index], list[5])
})

test('mergeFillQueue 超出保留长度时裁掉已播曲目且当前曲不变', () => {
  const list = Array.from({ length: 30 }, (_, i) => track(i))
  const current = list[25]
  const result = mergeFillQueue(list, [track(100)], 25, 20)
  assert.equal(result.list.length, 26)
  assert.equal(result.index, 20)
  assert.equal(result.list[result.index], current)
  assert.equal(result.list[0], list[5])
})

test('shouldCountSkip 只把不足阈值的切歌算作跳过', () => {
  assert.equal(shouldCountSkip(0, 30), true)
  assert.equal(shouldCountSkip(29.9, 30), true)
  assert.equal(shouldCountSkip(30, 30), false)
  assert.equal(shouldCountSkip(300, 30), false)
  // 拿不到播放时长时按跳过处理，避免误记为喜欢
  assert.equal(shouldCountSkip(undefined, 30), true)
})
