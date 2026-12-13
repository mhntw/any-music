// 音源沙箱：第三方音源脚本统一放进 Web Worker 执行，与界面线程隔离。
// 早期桌面端用的是隐藏 WebView 窗口，但那个窗口拥有完整 Tauri IPC，
// 脚本可以直接调用读文件、下载等命令；Worker 拿不到 IPC，只能走下面的白名单 RPC。
// 脚本发出的 lx_* 调用由主页面转给 Rust，Rust 下发的脚本通过 source://eval 事件转回来。
// 网络同样不放行：Worker 里的 fetch / XMLHttpRequest / importScripts 全部改道到
// Rust 的 lx_request，由它统一做 @connect 校验、内网地址拦截与体积/超时限制。
import { invoke } from '@tauri-apps/api/core'
// 音源 API 实现只此一份，桌面与 Android 加载同一份 lx.js
import lxSource from '../src-tauri/bridge/lx.js?raw'
// 网络出口改造层（fetch / XHR / importScripts 统一走 lx_request）
import { WORKER_NET } from './sourceNetShim.js'

// Worker 头部：补齐 lx.js 需要的浏览器全局（window、IPC 桥、错误事件），并处理主线程发来的消息
const WORKER_HEAD = `
self.window = self
var __rpcSeq = 0
var __rpcPending = {}
self.__TAURI_INTERNALS__ = {
  invoke: function (cmd, args) {
    return new Promise(function (resolve, reject) {
      var id = ++__rpcSeq
      __rpcPending[id] = { resolve: resolve, reject: reject }
      self.postMessage({ type: 'rpc', id: id, cmd: cmd, args: args })
    })
  },
}
self.addEventListener('message', function (event) {
  var data = event.data || {}
  if (data.type === 'rpc-result') {
    var pending = __rpcPending[data.id]
    delete __rpcPending[data.id]
    if (!pending) return
    if (data.ok) pending.resolve(data.data)
    else pending.reject(new Error(data.error || 'IPC 调用失败'))
    return
  }
  if (data.type === 'eval') {
    try {
      // 间接 eval 在 Worker 全局作用域执行，等价于桌面沙箱里的 window.eval
      ;(0, eval)(data.code)
    } catch (err) {
      self.postMessage({ type: 'eval-error', message: String((err && err.message) || err) })
    }
  }
});
`

function errorText(err) {
  if (err && err.message) return String(err.message)
  return String(err || '未知错误')
}

// Worker 里跑的是第三方脚本，只能让它调用音源桥命令。主窗口还能调用读文件、下载、
// 云同步等敏感命令（Rust 侧只校验窗口名），这里必须挡住，否则脚本可越权使用这些能力。
const RPC_COMMANDS = new Set([
  'lx_request',
  'lx_ready',
  'lx_inited',
  'lx_result',
  'lx_update_alert',
  'lx_error',
  'lx_zlib',
])

/**
 * 启动音源沙箱，返回 { eval(code), dispose() }。
 * eval 由 App.vue 转发 Rust 的 source://eval 事件。
 */
export function createSourceSandbox() {
  // lx.js 以 `(function () {` 开头，与前面拼接时必须有分号隔开，
  // 否则会按 ASI 规则连成一次调用（self.addEventListener(...)(function(){})）
  const url = URL.createObjectURL(
    new Blob([WORKER_HEAD, WORKER_NET, ';', lxSource], { type: 'text/javascript' }),
  )
  const worker = new Worker(url)
  let urlRevoked = false
  // Worker 已经开始跑脚本后 blob URL 就没用了，及时释放
  const revokeUrl = () => {
    if (urlRevoked) return
    urlRevoked = true
    URL.revokeObjectURL(url)
  }

  worker.onmessage = event => {
    const data = event.data || {}
    if (data.type === 'rpc') {
      revokeUrl()
      if (!RPC_COMMANDS.has(data.cmd)) {
        worker.postMessage({ type: 'rpc-result', id: data.id, ok: false, error: '不允许的调用' })
        return
      }
      // 用微任务包一层，避免在 onmessage 里同步抛错打断后续消息
      Promise.resolve()
        .then(() => invoke(data.cmd, data.args))
        .then(
          result => worker.postMessage({ type: 'rpc-result', id: data.id, ok: true, data: result }),
          err => worker.postMessage({ type: 'rpc-result', id: data.id, ok: false, error: errorText(err) }),
        )
      return
    }
    if (data.type === 'eval-error') {
      void invoke('lx_error', { message: '音源脚本执行失败：' + errorText(data.message) }).catch(() => {})
    }
  }

  // 脚本里的死循环或内存爆掉会让 Worker 直接挂掉，这里只上报错误，
  // 由用户重新启用/切换音源触发重建（见 App.vue 的 restartSourceSandbox），
  // 避免自动重启陷入反复崩溃
  worker.onerror = event => {
    event?.preventDefault?.()
    void invoke('lx_error', { message: '音源沙箱异常：' + errorText(event?.message) }).catch(() => {})
  }

  return {
    eval(code) {
      if (typeof code === 'string' && code) worker.postMessage({ type: 'eval', code })
    },
    dispose() {
      worker.terminate()
      revokeUrl()
    },
  }
}
