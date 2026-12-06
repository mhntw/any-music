import test from 'node:test'
import assert from 'node:assert/strict'
import { ref } from 'vue'
import { createQueueStore } from './useQueue.js'

const track = (id, name = '歌曲') => ({
  id,
  name,
  source: 'kw',
  singer: '歌手',
  interval: '03:00',
})

function setup(initial = null) {
  const store = new Map()
  if (initial !== null) store.set('test-queue', initial)
  const originalStorage = globalThis.localStorage
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
    removeItem: key => store.delete(key),
  }
  const playingList = ref([])
  const currentIndex = ref(-1)
  const currentTime = ref(0)
  const audio = ref(null)
  const lastTrack = ref(null)
  const fetched = []
  const queue = createQueueStore({
    playingList,
    currentIndex,
    currentTime,
    audio,
    lastTrack,
    queueKey: 'test-queue',
    fetchExtras: item => {
      fetched.push(item)
      return Promise.resolve()
    },
  })
  return {
    ...queue,
    playingList,
    currentIndex,
    currentTime,
    audio,
    lastTrack,
    fetched,
    restoreStorage: () => {
      globalThis.localStorage = originalStorage
    },
  }
}

test('队列保存后可以恢复歌曲、下标和进度', () => {
  const ctx = setup()
  try {
    ctx.playingList.value = [track('1'), track('2')]
    ctx.currentIndex.value = 1
    ctx.currentTime.value = 42
    ctx.saveQueue(true)

    ctx.playingList.value = []
    ctx.currentIndex.value = -1
    ctx.currentTime.value = 0
    assert.equal(ctx.restoreQueue(), true)
    assert.deepEqual(
      ctx.playingList.value.map(item => item.id),
      ['1', '2'],
    )
    assert.equal(ctx.currentIndex.value, 1)
    assert.equal(ctx.currentTime.value, 42)
    assert.equal(ctx.lastTrack.value?.id, '2')
    // 恢复后立即补封面和歌词
    assert.equal(ctx.fetched.length, 1)
  } finally {
    ctx.restoreStorage()
  }
})

test('没有队列快照时恢复返回 false', () => {
  const ctx = setup()
  try {
    assert.equal(ctx.restoreQueue(), false)
  } finally {
    ctx.restoreStorage()
  }
})

test('恢复进度只保留给同一首歌，切到其他歌时清除', () => {
  const snapshot = JSON.stringify({ list: [track('1')], currentIndex: 0, currentTime: 30 })
  const ctx = setup(snapshot)
  try {
    ctx.restoreQueue()
    // 播放另一首：不保留旧进度
    assert.equal(ctx.keepRestoreFor({ id: '2' }), false)
    assert.equal(ctx.pendingRestore(), 0)

    // 重新恢复后播放同一首：保留
    ctx.restoreQueue()
    assert.equal(ctx.keepRestoreFor({ id: '1' }), true)
    assert.equal(ctx.pendingRestore(), 30)
  } finally {
    ctx.restoreStorage()
  }
})

test('元数据就绪后应用恢复进度，越界时忽略并清除', () => {
  const snapshot = JSON.stringify({ list: [track('1')], currentIndex: 0, currentTime: 30 })
  const ctx = setup(snapshot)
  try {
    ctx.restoreQueue()
    const audio = { duration: 100, currentTime: 0 }
    ctx.audio.value = audio
    ctx.applyRestoreTime()
    assert.equal(audio.currentTime, 30)
    assert.equal(ctx.currentTime.value, 30)
    assert.equal(ctx.pendingRestore(), 0)

    // 进度超过音频时长时不定位，但要清除待恢复值
    ctx.restoreQueue()
    const shortAudio = { duration: 10, currentTime: 0 }
    ctx.audio.value = shortAudio
    ctx.applyRestoreTime()
    assert.equal(shortAudio.currentTime, 0)
    assert.equal(ctx.pendingRestore(), 0)
  } finally {
    ctx.restoreStorage()
  }
})
