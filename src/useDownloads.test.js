import test from 'node:test'
import assert from 'node:assert/strict'
import { ref } from 'vue'
import { useDownloads } from './useDownloads.js'
import { resolvedKey } from './utils.js'

// 下载记录会写 localStorage，Node 环境用内存实现
const store = new Map()
globalThis.localStorage = {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key),
  clear: () => store.clear(),
}

const track = {
  id: 'kw:1',
  name: '晴天',
  singer: '周杰伦',
  source: 'kw',
  songmid: '1',
  interval: '04:29',
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const deferred = () => {
  let resolve
  const promise = new Promise(done => {
    resolve = done
  })
  return { promise, resolve }
}

function setup({ resolveTrackUrl, request }) {
  return useDownloads({
    resolveTrackUrl,
    fetchExtras: async () => {},
    extras: ref({}),
    playTrack: () => {},
    request,
  })
}

test('下载完成后写入路径与完成状态', async () => {
  store.clear()
  const calls = []
  const api = setup({
    resolveTrackUrl: async () => ({ url: 'https://a/1.mp3' }),
    request: async (command, args) => {
      calls.push({ command, args })
      return '/tmp/晴天.mp3'
    },
  })
  api.downloadTrack(track)
  assert.equal(api.downloads.value[0].status, 'downloading')

  await sleep(10)
  assert.equal(api.downloads.value[0].status, 'done')
  assert.equal(api.downloads.value[0].path, '/tmp/晴天.mp3')
  assert.equal(calls.filter(call => call.command === 'download_music').length, 1)
})

test('取消后迟到的解析结果不会再发起下载', async () => {
  store.clear()
  const gate = deferred()
  const calls = []
  const api = setup({
    resolveTrackUrl: () => gate.promise,
    request: async command => {
      calls.push(command)
      return '/tmp/a.mp3'
    },
  })
  api.downloadTrack(track)
  api.cancelDownload(track)
  gate.resolve({ url: 'https://a/1.mp3' })
  await sleep(10)

  assert.equal(api.downloads.value[0].status, 'error')
  assert.equal(api.downloads.value[0].message, '已取消')
  assert.equal(calls.includes('download_music'), false)
})

test('重试后旧任务迟到的结果不会覆盖新任务', async () => {
  store.clear()
  const first = deferred()
  let attempt = 0
  const calls = []
  const api = setup({
    resolveTrackUrl: () => {
      attempt += 1
      return attempt === 1 ? first.promise : Promise.resolve({ url: 'https://a/2.mp3' })
    },
    request: async command => {
      calls.push(command)
      return '/tmp/new.mp3'
    },
  })
  api.downloadTrack(track)
  api.cancelDownload(track)
  api.retryDownload(api.downloads.value[0])
  await sleep(10)

  assert.equal(api.downloads.value[0].status, 'done')
  assert.equal(api.downloads.value[0].path, '/tmp/new.mp3')

  // 旧任务此时才返回，不应再发起下载或改写状态
  first.resolve({ url: 'https://a/1.mp3' })
  await sleep(10)
  assert.equal(api.downloads.value[0].status, 'done')
  assert.equal(calls.filter(command => command === 'download_music').length, 1)
})

test('删除记录后迟到的下载结果不再写回', async () => {
  store.clear()
  const gate = deferred()
  const api = setup({
    resolveTrackUrl: async () => ({ url: 'https://a/1.mp3' }),
    request: async () => {
      await gate.promise
      return '/tmp/a.mp3'
    },
  })
  api.downloadTrack(track)
  await sleep(5)
  api.removeDownload(track)
  gate.resolve()
  await sleep(10)

  assert.equal(api.downloads.value.length, 0)
})

test('旧任务的进度事件不会覆盖新任务进度', async () => {
  store.clear()
  const gate = deferred()
  const api = setup({
    resolveTrackUrl: async () => ({ url: 'https://a/1.mp3' }),
    request: async () => {
      await gate.promise
      return '/tmp/a.mp3'
    },
  })
  api.downloadTrack(track)
  await sleep(5)

  api.onDownloadProgress({ taskId: `${resolvedKey(track)}#1`, received: 50, total: 100 })
  assert.equal(api.downloads.value[0].progress, 50)

  // 过期任务的进度不应改写
  api.onDownloadProgress({ taskId: `${resolvedKey(track)}#0`, received: 90, total: 100 })
  assert.equal(api.downloads.value[0].progress, 50)

  gate.resolve()
  await sleep(5)
})
