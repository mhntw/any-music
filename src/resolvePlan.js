// 播放解析链路的策略判定：只做判断，不访问网络、不读写响应式状态。
// 抽出来是为了让这些分支能被单元测试覆盖——解析相关的回归几乎都发生在这里。

// 音质尝试顺序：非会员常拿不到 320k，但同一首歌的 128k 可以播，
// 所以高音质失败后再降一档重试一次
export function qualityAttempts(quality) {
  return quality === '320k' ? ['320k', '128k'] : [quality]
}

// 只有「脚本正常响应却没有可用地址」才值得降档重试；
// 超时、网络错误说明脚本本身有问题，换成 128k 一样失败
export function isDowngradeRetryable(response) {
  if (!response) return false
  if (response.error) return true
  return !response.url
}

// 上次靠 B站兜底播放的记忆只用于提速：酷我/网易云在音源健康时仍先走在线线路，
// 不能把一次临时故障固化成长期音质降级
export function preferOnlineRoute({ source, hasSource, circuitOpen }) {
  return ['kw', 'wy'].includes(source) && Boolean(hasSource) && !circuitOpen
}

// 全部来源失败时的提示：保留每个来源的具体原因，便于区分「没版权」和「网络问题」
export function formatResolveFailure({ isKw, errors }) {
  const platform = isKw ? '酷我' : '音源'
  return `${platform}无法播放，${errors || '未返回可用地址'}，B站也未匹配到可播放内容`
}
