<script setup>
import { computed, ref } from 'vue'

// 顶栏：搜索框与设置入口。关键词本身仍由 App.vue 持有，
// 这里通过 state.keyword（ref）读写：父组件只传引用、不读取它的值，
// 输入时不会因为关键词变化触发整页重新渲染。
const props = defineProps({
  state: { type: Object, required: true },
  loading: { type: Boolean, default: false },
  android: { type: Boolean, default: false },
  // 设置页打开时齿轮变成返回箭头，入口即出口，不用再额外放一个控件
  settingsOpen: { type: Boolean, default: false },
})

const emit = defineEmits(['search', 'focus', 'toggle-nav', 'home', 'open-settings', 'close-settings'])

const keyword = computed({
  get: () => props.state.keyword.value,
  set: value => {
    props.state.keyword.value = value
  },
})

const inputEl = ref(null)

function focus() {
  inputEl.value?.focus()
}
function submit() {
  emit('search')
}

defineExpose({ focus })
</script>

<template>
  <header class="toolbar" data-tauri-drag-region>
    <button
      v-if="!android"
      type="button"
      class="nav-toggle"
      aria-label="打开导航"
      @click.stop="emit('toggle-nav')"
    >
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-menu" /></svg>
    </button>
    <button
      v-else
      type="button"
      class="nav-home"
      aria-label="回到发现音乐"
      @click.stop="emit('home')"
    >
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-home" /></svg>
    </button>
    <form class="search" @submit.prevent="submit">
      <input
        ref="inputEl"
        v-model="keyword"
        type="search"
        placeholder="搜索歌曲、歌手，例如：周杰伦"
        aria-label="搜索歌曲"
        @focus="emit('focus')"
      />
      <button type="submit" :disabled="loading || !keyword.trim()">{{ loading ? '搜索中…' : '搜索' }}</button>
    </form>
    <!-- 设置页里由返回箭头占用齿轮位置：箭头表示"回到上一页"，不用 X 以免被当成关闭程序 -->
    <button
      type="button"
      class="toolbar-icon"
      :aria-label="settingsOpen ? '关闭设置' : '设置'"
      @click="settingsOpen ? emit('close-settings') : emit('open-settings')"
    >
      <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="settingsOpen ? '#icon-arrow-left' : '#icon-setting'" /></svg>
    </button>
  </header>
</template>
