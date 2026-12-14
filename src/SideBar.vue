<script setup>
// 左侧导航：只负责展示与转发点击，当前页面状态仍由 App.vue 持有。
defineProps({
  activeNav: { type: String, default: 'search' },
  listTab: { type: String, default: 'temp' },
})

const emit = defineEmits(['search', 'list', 'dismiss'])
</script>

<template>
  <aside class="aside" @click="emit('dismiss')">
    <button type="button" class="brand" @click="emit('search')">
      <svg class="icon brand-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-note" /></svg>
      <span class="brand-text">Any Music</span>
    </button>
    <nav class="nav" role="toolbar" aria-label="主导航">
      <button
        type="button"
        class="nav-item"
        :class="{ active: activeNav === 'search' }"
        @click="emit('search')"
      >
        <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-compass" /></svg>
        发现音乐
      </button>
      <button
        type="button"
        class="nav-item"
        :class="{ active: activeNav === 'favorite' && listTab === 'love' }"
        @click="emit('list', 'love')"
      >
        <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-heart" /></svg>
        我喜欢的音乐
      </button>
      <button
        type="button"
        class="nav-item"
        :class="{ active: activeNav === 'favorite' && listTab === 'temp' }"
        @click="emit('list', 'temp')"
      >
        <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-clock" /></svg>
        最近播放
      </button>
      <button
        type="button"
        class="nav-item"
        :class="{ active: activeNav === 'favorite' && listTab === 'downloads' }"
        @click="emit('list', 'downloads')"
      >
        <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-download" /></svg>
        下载管理
      </button>
      <button
        type="button"
        class="nav-item"
        :class="{ active: activeNav === 'favorite' && listTab === 'local' }"
        @click="emit('list', 'local')"
      >
        <svg class="icon nav-icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-folder" /></svg>
        本地音乐
      </button>
    </nav>
  </aside>
</template>
