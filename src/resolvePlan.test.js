import test from 'node:test'
import assert from 'node:assert/strict'
import {
  formatResolveFailure,
  isDowngradeRetryable,
  preferOnlineRoute,
  qualityAttempts,
} from './resolvePlan.js'

test('qualityAttempts 高音质失败后降一档重试', () => {
  assert.deepEqual(qualityAttempts('320k'), ['320k', '128k'])
  // 本来就是标准音质时不再重试，避免同档位请求两次
  assert.deepEqual(qualityAttempts('128k'), ['128k'])
})

test('isDowngradeRetryable 只对“脚本有响应但没有地址”重试', () => {
  // 脚本正常返回错误（如非会员、无版权）
  assert.equal(isDowngradeRetryable({ error: 'no copyright' }), true)
  // 脚本正常返回但没有 url
  assert.equal(isDowngradeRetryable({ url: '' }), true)
  assert.equal(isDowngradeRetryable({}), true)
  // 已经拿到地址：成功，不需要重试
  assert.equal(isDowngradeRetryable({ url: 'https://a.com/1.mp3' }), false)
  // 没有响应对象（超时、网络异常）不重试
  assert.equal(isDowngradeRetryable(null), false)
})

test('preferOnlineRoute 音源健康时不使用 B站记忆', () => {
  assert.equal(preferOnlineRoute({ source: 'kw', hasSource: true, circuitOpen: false }), true)
  assert.equal(preferOnlineRoute({ source: 'wy', hasSource: true, circuitOpen: false }), true)
  // 音源熔断中：走记忆的 B站线路，避免每次都白等一轮
  assert.equal(preferOnlineRoute({ source: 'kw', hasSource: true, circuitOpen: true }), false)
  // 没有启用音源：没有在线线路可走
  assert.equal(preferOnlineRoute({ source: 'kw', hasSource: false, circuitOpen: false }), false)
  // 本身就是 B站/本地歌曲，不涉及记忆线路
  assert.equal(preferOnlineRoute({ source: 'bili', hasSource: true, circuitOpen: false }), false)
})

test('formatResolveFailure 汇总各来源原因', () => {
  assert.equal(
    formatResolveFailure({ isKw: true, errors: '酷我最近解析失败，已跳过' }),
    '酷我无法播放，酷我最近解析失败，已跳过，B站也未匹配到可播放内容',
  )
  // 没有任何错误信息时给出兜底文案，避免出现空括号
  assert.equal(
    formatResolveFailure({ isKw: false, errors: '' }),
    '音源无法播放，未返回可用地址，B站也未匹配到可播放内容',
  )
})
