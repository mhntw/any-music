// 音源沙箱网络层的契约测试：脚本里的 fetch / XHR / importScripts 必须走 lx_request，
// 否则第三方脚本可以绕过 @connect 白名单直接访问任意地址。
import test from 'node:test'
import assert from 'node:assert/strict'
import { WORKER_NET } from './sourceNetShim.js'

function response(body, extra) {
  return Object.assign(
    { statusCode: 200, statusMessage: 'OK', headers: {}, bytes: body.length, body, raw: [] },
    extra || {},
  )
}

// 在独立作用域里跑一遍 Worker 网络层，self 用桩对象代替
function load(invokeImpl) {
  const calls = []
  const messages = []
  const self = {
    __TAURI_INTERNALS__: {
      invoke(cmd, args) {
        calls.push({ cmd, args })
        return Promise.resolve(invokeImpl(cmd, args))
      },
    },
    postMessage(message) {
      messages.push(message)
    },
    navigator: {},
  }
  new Function('self', WORKER_NET)(self)
  return { self, calls, messages }
}

test('fetch 改走 lx_request 并还原响应', async () => {
  const { self, calls } = load(() => response('{"code":200}'))
  const res = await self.fetch('https://music.example.com/api?s=1')

  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'lx_request')
  assert.equal(calls[0].args.url, 'https://music.example.com/api?s=1')
  assert.equal(calls[0].args.options.method, 'GET')
  assert.equal(calls[0].args.options.timeout, 60000)
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '{"code":200}')
})

test('fetch 透传 method / header / body', async () => {
  const { self, calls } = load(() => response(''))
  await self.fetch('https://a.com/x', {
    method: 'post',
    headers: { 'X-Token': 'abc' },
    body: 'a=1',
  })

  const options = calls[0].args.options
  assert.equal(options.method, 'post')
  assert.deepEqual(options.headers, { 'X-Token': 'abc' })
  assert.equal(options.body, 'a=1')
})

test('fetch 支持 Headers 实例与自定义超时', async () => {
  const { self, calls } = load(() => response(''))
  const headers = new Headers({ Accept: 'application/json' })
  await self.fetch('https://a.com/x', { headers, timeout: 3000 })

  // Headers.forEach 会把名字统一成小写，Rust 侧解析 header 名本身不区分大小写
  assert.equal(calls[0].args.options.headers.accept, 'application/json')
  assert.equal(calls[0].args.options.timeout, 3000)
})

test('二进制请求体直接报错，不发出去', async () => {
  const { self, calls } = load(() => response(''))
  await assert.rejects(
    () => self.fetch('https://a.com/x', { method: 'POST', body: new Uint8Array([1, 2]) }),
    /二进制请求体/,
  )
  assert.equal(calls.length, 0)
})

test('FormData 里的文件项明确报错', async () => {
  const { self, calls } = load(() => response(''))
  const form = new FormData()
  form.append('name', 'abc')
  form.append('file', new Blob(['x']), 'a.txt')
  await assert.rejects(() => self.fetch('https://a.com/x', { method: 'POST', body: form }), /不支持上传文件/)
  assert.equal(calls.length, 0)
})

test('FormData 文本字段按 multipart 发出', async () => {
  const { self, calls } = load(() => response(''))
  const form = new FormData()
  form.append('name', 'abc')
  await self.fetch('https://a.com/x', { method: 'POST', body: form })

  const options = calls[0].args.options
  assert.match(options.headers['Content-Type'], /^multipart\/form-data; boundary=/)
  assert.match(options.body, /name="name"/)
  assert.match(options.body, /abc/)
})

test('Request 对象带请求体时明确报错', async () => {
  const { self, calls } = load(() => response(''))
  const request = new Request('https://a.com/x', { method: 'POST', body: 'a=1' })
  await assert.rejects(() => self.fetch(request), /Request 对象携带请求体/)
  assert.equal(calls.length, 0)
})

test('204 无响应体也能构造 Response', async () => {
  const { self } = load(() => response('', { statusCode: 204, statusMessage: 'No Content' }))
  const res = await self.fetch('https://a.com/x')
  assert.equal(res.status, 204)
  assert.equal(await res.text(), '')
})

test('响应 raw 字节可作为 arrayBuffer 读取', async () => {
  const { self } = load(() => response('ab', { raw: [97, 98] }))
  const res = await self.fetch('https://a.com/x')
  assert.deepEqual(Array.from(new Uint8Array(await res.arrayBuffer())), [97, 98])
})

test('AbortSignal 能取消请求', async () => {
  const { self } = load(() => new Promise(() => {}))
  const controller = new AbortController()
  const pending = self.fetch('https://a.com/x', { signal: controller.signal })
  controller.abort()
  await assert.rejects(() => pending, err => err.name === 'AbortError')
})

test('WebSocket / EventSource / Worker 被拦截', () => {
  const { self } = load(() => response(''))
  assert.throws(() => new self.WebSocket('wss://a.com'), /不允许使用 WebSocket/)
  assert.throws(() => new self.EventSource('https://a.com/sse'), /不允许使用 EventSource/)
  assert.throws(() => new self.Worker('a.js'), /不允许使用 Worker/)
})

test('XMLHttpRequest 走 lx_request 并回填状态', async () => {
  const { self, calls } = load(() => response('hello'))
  const xhr = new self.XMLHttpRequest()
  const loaded = new Promise(resolve => {
    xhr.onload = resolve
  })
  xhr.open('GET', 'https://a.com/x')
  xhr.setRequestHeader('Accept', 'text/plain')
  xhr.send()
  await loaded

  assert.equal(calls[0].args.options.headers.Accept, 'text/plain')
  assert.equal(xhr.status, 200)
  assert.equal(xhr.responseText, 'hello')
  assert.equal(xhr.readyState, 4)
})

test('importScripts 通过 lx_request 拉取并执行', async () => {
  const { self, calls } = load(() => response('self.__loaded = 42'))
  const previous = globalThis.self
  globalThis.self = self
  try {
    self.importScripts('https://a.com/lib.js')
    await new Promise(resolve => setTimeout(resolve, 20))
  } finally {
    globalThis.self = previous
  }

  assert.equal(calls[0].args.url, 'https://a.com/lib.js')
  assert.equal(self.__loaded, 42)
})
