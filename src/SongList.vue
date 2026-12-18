<script setup>
defineProps({
  tracks: { type: Array, default: () => [] },
  // 当前播放的歌曲，用于高亮
  current: { type: Object, default: null },
  // 歌手名是否可点击搜索
  singerLink: { type: Boolean, default: false },
  // 是否显示 B 站来源标签（搜索结果页使用）
  showSourceTag: { type: Boolean, default: false },
  // 已失效的曲目 id 集合（本地列表传入），仅用于标记，不影响播放逻辑
  missing: { type: Object, default: () => new Set() },
  // 统计文字（如「共 12 首」）。传入或提供 actions 插槽时，表头上方渲染工具条，
  // 让「统计 + 表头 + 行」成为列表的固定结构，调用方不需要自己拼
  summary: { type: String, default: '' },
  // 窄栏使用：隐藏专辑与时长列（播放队列面板）
  compact: { type: Boolean, default: false },
})
const emit = defineEmits(['play', 'menu', 'singer'])

// Android 触屏没有双击习惯，单击整行即播放；桌面（含带触摸屏的笔记本）仍保留双击，
// 避免点一下就误切歌。注意：Android WebView 里 (pointer: coarse) 可能是 false，
// 所以这里用 UA 判断，不用媒体查询
const isAndroidTouch = typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent)
let lastClickAt = 0
function onRowClick(track, index) {
  if (!isAndroidTouch) return
  // 连点第二下会紧跟着再触发 dblclick，这里做一次去重
  const now = Date.now()
  if (now - lastClickAt < 400) return
  lastClickAt = now
  emit('play', track, index)
}
function onRowDblClick(track, index) {
  if (!isAndroidTouch) emit('play', track, index)
}
</script>

<template>
  <div v-if="summary || $slots.actions" class="temp-toolbar">
    <span>{{ summary }}</span>
    <div class="temp-actions"><slot name="actions" /></div>
  </div>
  <div class="result-head">
    <span class="col-index">#</span>
    <span class="col-name">歌曲名</span>
    <span class="col-singer">歌手</span>
    <span v-if="!compact" class="col-album">专辑</span>
    <span v-if="!compact" class="col-time">时长</span>
  </div>
  <ul class="results">
    <li
      v-for="(track, index) in tracks"
      :key="`${track.source}:${track.id}`"
      class="track song-row list-row"
      :class="{ active: current && current.source === track.source && current.id === track.id, missing: missing.has(track.id) }"
      :title="missing.has(track.id) ? '文件已不在原位置，可从右键菜单从列表移除' : null"
      @click="onRowClick(track, index)"
      @dblclick="onRowDblClick(track, index)"
      @contextmenu.prevent.stop="$emit('menu', $event, track, index)"
    >
      <span class="col-index">{{ index + 1 }}</span>
      <span class="col-name">
        <span class="name-text">{{ track.name }}</span>
        <span v-if="showSourceTag && track.source === 'bili'" class="source-tag">B站</span>
        <span v-if="missing.has(track.id)" class="source-tag missing-tag">文件缺失</span>
      </span>
      <span
        v-if="singerLink"
        class="col-singer singer-link"
        @click.stop="$emit('singer', track)"
        @dblclick.stop.prevent
      >{{ track.singer }}</span>
      <span v-else class="col-singer">{{ track.singer || '-' }}</span>
      <span v-if="!compact" class="col-album">{{ track.albumName || '-' }}</span>
      <span v-if="!compact" class="col-time">{{ track.interval || '--:--' }}</span>
    </li>
  </ul>
</template>
