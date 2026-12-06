<script setup>
defineProps({
  tracks: { type: Array, default: () => [] },
  // 当前播放的歌曲，用于高亮
  current: { type: Object, default: null },
  // 歌手名是否可点击搜索
  singerLink: { type: Boolean, default: false },
  // 是否显示 B 站来源标签（搜索结果页使用）
  showSourceTag: { type: Boolean, default: false },
})
defineEmits(['play', 'menu', 'singer'])
</script>

<template>
  <div class="result-head">
    <span class="col-index">#</span>
    <span class="col-name">歌曲名</span>
    <span class="col-singer">歌手</span>
    <span class="col-album">专辑</span>
    <span class="col-time">时长</span>
  </div>
  <ul class="results">
    <li
      v-for="(track, index) in tracks"
      :key="`${track.source}:${track.id}`"
      class="track song-row"
      :class="{ active: current && current.source === track.source && current.id === track.id }"
      @dblclick="$emit('play', track)"
      @contextmenu.prevent.stop="$emit('menu', $event, track)"
    >
      <span class="col-index">{{ index + 1 }}</span>
      <span class="col-name">
        <span class="name-text">{{ track.name }}</span>
        <span v-if="showSourceTag && track.source === 'bili'" class="source-tag">B站</span>
      </span>
      <span
        v-if="singerLink"
        class="col-singer singer-link"
        title="搜索该歌手"
        @click.stop="$emit('singer', track)"
        @dblclick.stop.prevent
      >{{ track.singer }}</span>
      <span v-else class="col-singer">{{ track.singer || '-' }}</span>
      <span class="col-album">{{ track.albumName || '-' }}</span>
      <span class="col-time">{{ track.interval || '--:--' }}</span>
    </li>
  </ul>
</template>
