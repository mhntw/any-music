// Worker 网络层：脚本里的 fetch / XMLHttpRequest / importScripts 一律改走 Rust 的 lx_request。
// 直接放行的话脚本能绕过 @connect 白名单、访问本机与内网服务，Worker 隔离就只剩个壳。
// 这里只做参数与响应格式转换，域名校验、重定向逐跳校验、内网拦截、体积与超时上限都在 Rust 侧。
export const WORKER_NET = `
;(function () {
  var call = self.__TAURI_INTERNALS__.invoke
  var DEFAULT_TIMEOUT = 60000
  var CRLF = String.fromCharCode(13, 10)
  var TEXT = new TextEncoder()

  function fail(message, name) {
    var err = new Error(message)
    if (name) err.name = name
    return err
  }

  function isBinary(value) {
    if (typeof ArrayBuffer === 'undefined' || value === null || typeof value !== 'object') return false
    if (value instanceof ArrayBuffer) return true
    if (typeof ArrayBuffer.isView === 'function' && ArrayBuffer.isView(value)) return true
    return typeof Blob !== 'undefined' && value instanceof Blob
  }

  function hasHeader(headers, name) {
    var lower = String(name).toLowerCase()
    return Object.keys(headers).some(function (key) { return key.toLowerCase() === lower })
  }

  function addHeaders(target, source) {
    if (!source) return target
    if (Array.isArray(source)) {
      for (var i = 0; i < source.length; i++) target[source[i][0]] = source[i][1]
      return target
    }
    if (typeof source.forEach === 'function') {
      source.forEach(function (value, key) { target[key] = value })
      return target
    }
    Object.keys(source).forEach(function (key) { target[key] = source[key] })
    return target
  }

  // Rust 侧的 body 是 String，二进制会被 UTF-8 编码破坏；
  // 与其静默发出坏数据，不如明确报错，让脚本作者改用 lx.request
  function prepare(body, headers) {
    if (body === undefined || body === null) return { body: undefined, headers: headers }
    if (typeof body === 'string') return { body: body, headers: headers }
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      if (!hasHeader(headers, 'content-type')) headers['Content-Type'] = 'application/x-www-form-urlencoded'
      return { body: body.toString(), headers: headers }
    }
    if (typeof FormData !== 'undefined' && body instanceof FormData) {
      var boundary = '----AnyMusicForm' + Date.now().toString(16)
      var parts = []
      body.forEach(function (value, key) {
        // 文件项是 File/Blob，转成字符串会变成 "[object File]"，必须明确拒绝
        if (typeof value !== 'string') throw fail('音源沙箱不支持上传文件，请改用 lx.request')
        parts.push('--' + boundary + CRLF + 'Content-Disposition: form-data; name="' + key + '"' + CRLF + CRLF + value + CRLF)
      })
      parts.push('--' + boundary + '--' + CRLF)
      headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary
      return { body: parts.join(''), headers: headers }
    }
    if (isBinary(body)) throw fail('音源沙箱不支持二进制请求体，请改用 lx.request')
    return { body: String(body), headers: headers }
  }

  function toResponse(resp, url) {
    var status = typeof resp.statusCode === 'number' ? resp.statusCode : 0
    var headers = new Headers()
    var source = resp.headers || {}
    Object.keys(source).forEach(function (key) {
      try { headers.set(key, source[key]) } catch (_) {}
    })
    var bytes = resp.raw && resp.raw.length ? new Uint8Array(resp.raw) : TEXT.encode(resp.body || '')
    // 204/304 不允许带响应体，否则 Response 构造会抛错
    var payload = status === 204 || status === 304 ? null : bytes
    var response = new Response(payload, {
      status: status >= 200 ? status : 200,
      statusText: resp.statusMessage || '',
      headers: headers,
    })
    try { Object.defineProperty(response, 'url', { value: url }) } catch (_) {}
    return response
  }

  function request(url, options) {
    return call('lx_request', { url: url, options: options })
  }

  self.fetch = function (input, init) {
    var options = init || {}
    var url = typeof input === 'string' ? input : (input && input.url) || String(input)
    var method = options.method || (input && input.method) || 'GET'
    var headers = addHeaders(addHeaders({}, input && input.headers), options.headers)
    var signal = options.signal || (input && input.signal) || null
    return new Promise(function (resolve, reject) {
      var prepared
      try {
        // Request 对象的请求体读不出来，静默丢掉会发出一个语义完全不同的请求
        if (input && typeof input === 'object' && !options.body && input.body && !input.bodyUsed) {
          throw fail('不支持用 Request 对象携带请求体，请改用 fetch(url, { body })')
        }
        prepared = prepare(options.body, headers)
      } catch (err) { reject(err); return }
      if (signal && signal.aborted) { reject(fail('请求已取消', 'AbortError')); return }
      var done = false
      var settle = function () {
        done = true
        if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort)
      }
      var onAbort = function () {
        if (done) return
        settle()
        reject(fail('请求已取消', 'AbortError'))
      }
      if (signal && signal.addEventListener) signal.addEventListener('abort', onAbort)
      request(url, {
        method: String(method),
        headers: prepared.headers,
        body: prepared.body,
        timeout: typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : DEFAULT_TIMEOUT,
      }).then(function (resp) {
        if (done) return
        settle()
        try { resolve(toResponse(resp, url)) } catch (err) { reject(err) }
      }, function (err) {
        if (done) return
        settle()
        reject(fail(String((err && err.message) || err)))
      })
    })
  }

  // 极简 XMLHttpRequest：只覆盖脚本常用的 open/send/onload/responseText/status
  function Xhr() {
    this.readyState = 0
    this.status = 0
    this.statusText = ''
    this.response = null
    this.responseText = ''
    this.responseType = ''
    this.timeout = 0
    this.withCredentials = false
    this.onreadystatechange = null
    this.onload = null
    this.onerror = null
    this.onloadend = null
    this.ontimeout = null
    this.onabort = null
    this.__method = 'GET'
    this.__url = ''
    this.__headers = {}
    this.__respHeaders = {}
    this.__listeners = {}
    this.__aborted = false
  }
  Xhr.prototype.addEventListener = function (type, fn) {
    if (!this.__listeners[type]) this.__listeners[type] = []
    this.__listeners[type].push(fn)
  }
  Xhr.prototype.removeEventListener = function (type, fn) {
    var list = this.__listeners[type] || []
    var index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  }
  Xhr.prototype.__emit = function (type) {
    var event = { type: type, target: this, currentTarget: this }
    var handler = this['on' + type]
    if (typeof handler === 'function') {
      try { handler.call(this, event) } catch (_) {}
    }
    var list = (this.__listeners[type] || []).slice()
    for (var i = 0; i < list.length; i++) {
      try { list[i].call(this, event) } catch (_) {}
    }
  }
  Xhr.prototype.open = function (method, url) {
    this.__method = method || 'GET'
    this.__url = url
    this.readyState = 1
    this.__emit('readystatechange')
  }
  Xhr.prototype.setRequestHeader = function (name, value) {
    this.__headers[name] = value
  }
  Xhr.prototype.getResponseHeader = function (name) {
    var lower = String(name).toLowerCase()
    var keys = Object.keys(this.__respHeaders)
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].toLowerCase() === lower) return this.__respHeaders[keys[i]]
    }
    return null
  }
  Xhr.prototype.getAllResponseHeaders = function () {
    var self_ = this
    return Object.keys(this.__respHeaders).map(function (key) {
      return key.toLowerCase() + ': ' + self_.__respHeaders[key]
    }).join(CRLF)
  }
  Xhr.prototype.abort = function () {
    this.__aborted = true
  }
  Xhr.prototype.send = function (body) {
    var xhr = this
    if (this.readyState !== 1) throw fail('XMLHttpRequest 未调用 open')
    var prepared
    try { prepared = prepare(body, this.__headers) } catch (err) {
      this.readyState = 4
      this.__emit('readystatechange')
      this.__emit('error')
      this.__emit('loadend')
      throw err
    }
    request(this.__url, {
      method: String(this.__method),
      headers: prepared.headers,
      body: prepared.body,
      timeout: this.timeout > 0 ? this.timeout : DEFAULT_TIMEOUT,
    }).then(function (resp) {
      if (xhr.__aborted) {
        xhr.readyState = 4
        xhr.__emit('readystatechange')
        xhr.__emit('abort')
        xhr.__emit('loadend')
        return
      }
      xhr.status = resp.statusCode || 0
      xhr.statusText = resp.statusMessage || ''
      xhr.__respHeaders = resp.headers || {}
      xhr.readyState = 2
      xhr.__emit('readystatechange')
      xhr.readyState = 3
      xhr.__emit('readystatechange')
      var bytes = resp.raw && resp.raw.length ? new Uint8Array(resp.raw) : TEXT.encode(resp.body || '')
      if (xhr.responseType === 'arraybuffer') {
        xhr.response = bytes.buffer
      } else if (xhr.responseType === 'json') {
        try { xhr.response = JSON.parse(resp.body || 'null') } catch (_) { xhr.response = null }
      } else if (xhr.responseType === 'blob') {
        xhr.response = new Blob([bytes])
      } else {
        xhr.responseText = resp.body || ''
        xhr.response = xhr.responseText
      }
      xhr.readyState = 4
      xhr.__emit('readystatechange')
      xhr.__emit('load')
      xhr.__emit('loadend')
    }, function () {
      if (xhr.__aborted) {
        xhr.readyState = 4
        xhr.__emit('readystatechange')
        xhr.__emit('abort')
        xhr.__emit('loadend')
        return
      }
      xhr.readyState = 4
      xhr.status = 0
      xhr.__emit('readystatechange')
      xhr.__emit('error')
      xhr.__emit('loadend')
    })
  }
  self.XMLHttpRequest = Xhr

  // 嵌套 Worker / 长连接会重新拿到原始网络能力，必须堵掉
  function blocked(name) {
    return function () { throw fail('音源沙箱不允许使用 ' + name) }
  }
  self.WebSocket = blocked('WebSocket')
  self.EventSource = blocked('EventSource')
  self.Worker = blocked('Worker')
  self.SharedWorker = blocked('SharedWorker')
  try {
    if (self.navigator) self.navigator.sendBeacon = function () { return false }
  } catch (_) {}

  self.importScripts = function () {
    for (var i = 0; i < arguments.length; i++) {
      (function (url) {
        request(String(url), { method: 'GET', headers: {}, timeout: DEFAULT_TIMEOUT }).then(function (resp) {
          if (resp.statusCode >= 400) throw fail('加载失败 ' + resp.statusCode + '：' + url)
          ;(0, eval)(resp.body || '')
        }).catch(function (err) {
          self.postMessage({ type: 'eval-error', message: 'importScripts ' + String((err && err.message) || err) })
        })
      })(arguments[i])
    }
  }
})();
`
