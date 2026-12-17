<script setup>
import { computed, ref, watch } from 'vue'
import { formatTime } from './utils'

// 底栏播放器：只负责展示与转发操作，播放状态与解析逻辑仍在 App.vue / usePlayer 里。
// 播放进度是每秒更新多次的高频值，统一以 ref 形式放在 time 中传入：
// 父组件只传引用、不读取具体数值，避免每次 timeupdate 都触发整页重新渲染。
const props = defineProps({
  time: { type: Object, required: true },
  track: { type: Object, default: null },
  cover: { type: String, default: '' },
  fallbackInfo: { type: Object, default: null },
  sourceLabel: { type: String, default: '' },
  lyricLine: { type: Object, default: null },
  resolving: { type: Boolean, default: false },
  playing: { type: Boolean, default: false },
  favorite: { type: Boolean, default: false },
  commentOpen: { type: Boolean, default: false },
  queueOpen: { type: Boolean, default: false },
  mode: { type: Object, required: true },
  volume: { type: Number, default: 1 },
  muted: { type: Boolean, default: false },
  android: { type: Boolean, default: false },
})

const emit = defineEmits([
  'seek',
  'volume',
  'prev',
  'next',
  'toggle-play',
  'toggle-favorite',
  'toggle-comments',
  'cycle-mode',
  'toggle-queue',
  'toggle-mute',
  'toggle-lyric',
  'cover-error',
])

const currentTime = computed(() => props.time.currentTime.value)
const duration = computed(() => props.time.duration.value)
const progressPercent = computed(() => props.time.progressPercent.value)

// 点亮喜欢时给一次反馈：红心弹一下 + 一圈扩散；取消喜欢不播放
const burst = ref(false)
let burstTimer = null
watch(
  () => props.favorite,
  (now, before) => {
    if (!now || before) return
    clearTimeout(burstTimer)
    burst.value = true
    burstTimer = setTimeout(() => {
      burst.value = false
    }, 560)
  },
)
</script>

<template>
  <footer class="player">
    <div v-if="track" class="player-progress" :style="{ '--pct': `${progressPercent}%` }">
      <input
        class="seek-range"
        type="range"
        min="0"
        max="1000"
        step="10"
        :value="Math.round(progressPercent * 10)"
        aria-label="播放进度"
        @input="emit('seek', Number($event.target.value))"
      />
    </div>
    <div v-if="track" class="player-time" aria-hidden="true">
      <span>{{ formatTime(currentTime) }}</span>
      <span class="time-sep">/</span>
      <span>{{ formatTime(duration) }}</span>
    </div>
    <div v-if="track" class="player-inner">
      <div class="bar-main">
        <img
          v-if="cover"
          class="cover cover-btn"
          :src="cover"
          alt=""
          title="查看歌词"
          referrerpolicy="no-referrer"
          @click="emit('toggle-lyric')"
          @error="emit('cover-error')"
        />
        <div v-else class="cover cover-btn placeholder" title="查看歌词" @click="emit('toggle-lyric')">♪</div>
        <div class="playing-info">
          <div class="song-line">
            <span class="song-name">{{ track.name }}</span>
            <span v-if="track.singer" class="song-artist">{{ track.singer }}</span>
            <span v-if="fallbackInfo" class="source-hint">B站</span>
            <span v-else-if="sourceLabel" class="source-hint">{{ sourceLabel }}</span>
          </div>
          <div v-if="resolving" class="bar-lyric resolving">正在解析播放地址…</div>
          <div v-else-if="lyricLine" class="bar-lyric">{{ lyricLine.text }}</div>
        </div>
      </div>
      <div v-if="!android" class="bar-actions">
        <button
          type="button"
          class="bar-btn fav"
          :class="{ active: favorite, burst }"
          :aria-label="favorite ? '取消喜欢' : '喜欢'"
          :data-tip="favorite ? '取消喜欢' : '喜欢'"
          @click="emit('toggle-favorite')"
        >
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="favorite ? '#icon-heart-solid' : '#icon-heart'" /></svg>
          <span v-if="burst" class="heart-burst" aria-hidden="true"></span>
        </button>
        <button
          type="button"
          class="bar-btn comment"
          :class="{ active: commentOpen }"
          aria-label="评论"
          data-tip="评论"
          @click.stop="emit('toggle-comments')"
        >
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-comment" /></svg>
        </button>
        <button type="button" class="bar-btn" :aria-label="`播放模式：${mode.label}`" :data-tip="mode.label" @click.stop="emit('cycle-mode')">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="mode.icon" /></svg>
        </button>
        <button
          type="button"
          class="bar-btn"
          :class="{ active: queueOpen }"
          aria-label="播放队列"
          data-tip="播放队列"
          @click.stop="emit('toggle-queue')"
        >
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-queue" /></svg>
        </button>
        <div class="volume">
          <button
            type="button"
            class="bar-btn"
            :aria-label="muted ? '取消静音' : '静音'"
            :data-tip="muted ? '取消静音' : '静音'"
            @click.stop="emit('toggle-mute')"
          >
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="muted || volume === 0 ? '#icon-volume-mute' : '#icon-volume'" /></svg>
          </button>
          <input
            class="volume-range"
            type="range"
            min="0"
            max="100"
            step="1"
            :value="muted ? 0 : Math.round(volume * 100)"
            aria-label="音量"
            @input="emit('volume', Number($event.target.value))"
          />
        </div>
      </div>
      <div class="controls">
        <button type="button" aria-label="上一首" data-tip="上一首" @click="emit('prev')">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-prev-line" /></svg>
        </button>
        <button class="main-control" type="button" :aria-label="playing ? '暂停' : '播放'" :data-tip="playing ? '暂停' : '播放'" @click="emit('toggle-play')">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use :href="playing ? '#icon-pause-line' : '#icon-play-line'" /></svg>
        </button>
        <button type="button" aria-label="下一首" data-tip="下一首" @click="emit('next')">
          <svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-next-line" /></svg>
        </button>
      </div>
    </div>
    <div v-else class="player-inner player-idle">
      <div class="bar-main">
        <div class="cover placeholder">♪</div>
        <div class="playing-info">
          <div class="song-line"><span class="song-name">Some Music</span></div>
          <div class="bar-lyric">没有播放记录</div>
        </div>
      </div>
    </div>
  </footer>
</template>
