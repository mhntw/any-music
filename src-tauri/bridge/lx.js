(function () {
  function invoke(cmd, args) {
    var internals = window.__TAURI_INTERNALS__
    if (internals && typeof internals.invoke === 'function') return internals.invoke(cmd, args)
    if (window.__TAURI__ && window.__TAURI__.core) return window.__TAURI__.core.invoke(cmd, args)
    return Promise.reject(new Error('Tauri IPC 不可用'))
  }

  function errorMessage(reason) {
    if (reason && reason.errors) {
      return Array.prototype.map.call(reason.errors, errorMessage).join(' | ')
    }
    if (reason && reason.message) return String(reason.message)
    return String(reason || 'unknown error')
  }

  var isInitedApi = false
  var isShowedUpdateAlert = false

  window.addEventListener('error', function (event) {
    void invoke('lx_error', { message: errorMessage(event.error || event.message) })
  })
  window.addEventListener('unhandledrejection', function (event) {
    void invoke('lx_error', { message: errorMessage(event.reason) })
  })

  var EVENT_NAMES = {
    request: 'request',
    inited: 'inited',
    updateAlert: 'updateAlert',
  }
  var EVENT_NAME_LIST = ['request', 'inited', 'updateAlert']
  var handlers = { request: null }

  // ── Buffer 兼容层：对齐 Node Buffer 的同步语义 ──────────────────────────
  function utf8Bytes(str) {
    return new TextEncoder().encode(str)
  }

  function bytesFromString(str, encoding) {
    var enc = String(encoding || 'utf8').toLowerCase()
    if (enc === 'hex') {
      var clean = String(str).replace(/\s/g, '')
      var out = new Uint8Array(Math.floor(clean.length / 2))
      for (var i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16) & 0xff
      return out
    }
    if (enc === 'base64') {
      var binary = atob(String(str))
      var bytes = new Uint8Array(binary.length)
      for (var j = 0; j < binary.length; j++) bytes[j] = binary.charCodeAt(j) & 0xff
      return bytes
    }
    if (enc === 'binary' || enc === 'latin1' || enc === 'ascii') {
      var raw = String(str)
      var buf = new Uint8Array(raw.length)
      for (var k = 0; k < raw.length; k++) buf[k] = raw.charCodeAt(k) & 0xff
      return buf
    }
    return utf8Bytes(String(str))
  }

  function bytesToString(bytes, encoding) {
    var enc = String(encoding || 'utf8').toLowerCase()
    if (enc === 'hex') {
      var hex = ''
      for (var i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0')
      return hex
    }
    if (enc === 'base64' || enc === 'base64url') {
      var binary = ''
      for (var j = 0; j < bytes.length; j++) binary += String.fromCharCode(bytes[j])
      var result = btoa(binary)
      return enc === 'base64url' ? result.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : result
    }
    if (enc === 'binary' || enc === 'latin1' || enc === 'ascii') {
      var raw = ''
      for (var k = 0; k < bytes.length; k++) raw += String.fromCharCode(bytes[k])
      return raw
    }
    return new TextDecoder().decode(bytes)
  }

  function LXBuffer(value, encoding, length) {
    var self
    if (typeof value === 'number') {
      self = new Uint8Array(value < 0 ? 0 : value)
    } else if (value instanceof ArrayBuffer) {
      self = new Uint8Array(value, encoding || 0, length)
    } else if (ArrayBuffer.isView(value)) {
      self = new Uint8Array(value.byteLength)
      self.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength))
    } else if (typeof value === 'string') {
      var bytes = bytesFromString(value, encoding)
      self = new Uint8Array(bytes.length)
      self.set(bytes)
    } else if (Array.isArray(value)) {
      self = new Uint8Array(value.length)
      for (var i = 0; i < value.length; i++) self[i] = value[i] & 0xff
    } else {
      self = new Uint8Array(0)
    }
    Object.setPrototypeOf(self, LXBuffer.prototype)
    return self
  }
  LXBuffer.prototype = Object.create(Uint8Array.prototype)
  LXBuffer.prototype.constructor = LXBuffer

  LXBuffer.from = function (value, encoding) {
    if (value instanceof LXBuffer) return new LXBuffer(value)
    return new LXBuffer(value, encoding)
  }
  LXBuffer.alloc = function (size, fill) {
    var buf = new LXBuffer(size)
    if (fill != null) {
      if (typeof fill === 'string') {
        var bytes = bytesFromString(fill, 'utf8')
        for (var i = 0; i < buf.length; i++) buf[i] = bytes[i % bytes.length]
      } else {
        buf.fill(fill & 0xff)
      }
    }
    return buf
  }
  LXBuffer.concat = function (list, totalLength) {
    var items = list.filter(function (item) { return item && item.length })
    var size = typeof totalLength === 'number' ? totalLength : items.reduce(function (sum, item) { return sum + item.length }, 0)
    var out = new LXBuffer(size)
    var offset = 0
    for (var i = 0; i < items.length; i++) {
      out.set(items[i].subarray(0, Math.min(items[i].length, size - offset)), offset)
      offset += items[i].length
    }
    return out
  }
  LXBuffer.isBuffer = function (value) { return value instanceof LXBuffer }
  LXBuffer.prototype.toString = function (encoding) { return bytesToString(this, encoding) }
  LXBuffer.prototype.slice = function (start, end) { return new LXBuffer(this.subarray(start, end)) }
  LXBuffer.prototype.subarray = function (start, end) { return new LXBuffer(Uint8Array.prototype.subarray.call(this, start, end)) }
  LXBuffer.prototype.equals = function (other) {
    if (!other || other.length !== this.length) return false
    for (var i = 0; i < this.length; i++) if (this[i] !== other[i]) return false
    return true
  }

  function asBytes(value, encoding) {
    if (value instanceof LXBuffer) return value
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    if (Array.isArray(value)) return Uint8Array.from(value)
    if (typeof value === 'string') return bytesFromString(value, encoding)
    return new Uint8Array(0)
  }

  // ── AES：实现 Node createCipheriv 的 ECB/CBC/CTR 加密 ───────────────────
  var SBOX = [
    0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
    0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
    0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
    0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
    0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
    0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
    0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
    0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
    0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
    0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
    0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
    0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
    0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
    0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
    0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
    0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
  ]
  var RCON = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36]

  function gmul(a, b) {
    var product = 0
    for (var i = 0; i < 8; i++) {
      if (b & 1) product ^= a
      var highBit = a & 0x80
      a = (a << 1) & 0xff
      if (highBit) a ^= 0x1b
      b >>= 1
    }
    return product
  }

  function expandKey(key) {
    var nk = key.length / 4
    if (nk !== 4 && nk !== 6 && nk !== 8) throw new Error('Invalid AES key length')
    var rounds = nk + 6
    var words = []
    for (var i = 0; i < nk; i++) words.push([key[i * 4], key[i * 4 + 1], key[i * 4 + 2], key[i * 4 + 3]])
    for (var w = nk; w < 4 * (rounds + 1); w++) {
      var temp = words[w - 1].slice()
      if (w % nk === 0) {
        temp = [SBOX[temp[1]], SBOX[temp[2]], SBOX[temp[3]], SBOX[temp[0]]]
        temp[0] ^= RCON[w / nk - 1]
      } else if (nk > 6 && w % nk === 4) {
        temp = [SBOX[temp[0]], SBOX[temp[1]], SBOX[temp[2]], SBOX[temp[3]]]
      }
      var prev = words[w - nk]
      words.push([prev[0] ^ temp[0], prev[1] ^ temp[1], prev[2] ^ temp[2], prev[3] ^ temp[3]])
    }
    return { words: words, rounds: rounds }
  }

  function encryptBlock(block, schedule) {
    var state = block.slice()
    var words = schedule.words
    function addRoundKey(round) {
      for (var col = 0; col < 4; col++) {
        var word = words[round * 4 + col]
        for (var row = 0; row < 4; row++) state[col * 4 + row] ^= word[row]
      }
    }
    addRoundKey(0)
    for (var round = 1; round < schedule.rounds; round++) {
      for (var i = 0; i < 16; i++) state[i] = SBOX[state[i]]
      var original = state.slice()
      for (var row2 = 0; row2 < 4; row2++) {
        for (var col2 = 0; col2 < 4; col2++) {
          state[col2 * 4 + row2] = original[((col2 + row2) % 4) * 4 + row2]
        }
      }
      for (var c = 0; c < 4; c++) {
        var o = c * 4
        var a0 = state[o], a1 = state[o + 1], a2 = state[o + 2], a3 = state[o + 3]
        state[o] = gmul(a0, 2) ^ gmul(a1, 3) ^ a2 ^ a3
        state[o + 1] = a0 ^ gmul(a1, 2) ^ gmul(a2, 3) ^ a3
        state[o + 2] = a0 ^ a1 ^ gmul(a2, 2) ^ gmul(a3, 3)
        state[o + 3] = gmul(a0, 3) ^ a1 ^ a2 ^ gmul(a3, 2)
      }
      addRoundKey(round)
    }
    for (var b = 0; b < 16; b++) state[b] = SBOX[state[b]]
    var last = state.slice()
    for (var row3 = 0; row3 < 4; row3++) {
      for (var col3 = 0; col3 < 4; col3++) {
        state[col3 * 4 + row3] = last[((col3 + row3) % 4) * 4 + row3]
      }
    }
    addRoundKey(schedule.rounds)
    return state
  }

  function aesEncrypt(buffer, mode, key, iv) {
    var raw = asBytes(buffer)
    var keyBytes = asBytes(key)
    var schedule = expandKey(keyBytes)
    var name = String(mode || '').toLowerCase()
    var block = new Uint8Array(16)

    // createCipheriv 默认 autoPadding: true（PKCS#7），ECB/CBC 必须补齐整块
    var input = raw
    if (/ecb|cbc/.test(name)) {
      var padLength = 16 - (raw.length % 16)
      input = new Uint8Array(raw.length + padLength)
      input.set(raw)
      for (var p = raw.length; p < input.length; p++) input[p] = padLength
    }
    var result = new LXBuffer(input.length)

    if (/ecb/.test(name)) {
      for (var offset = 0; offset < input.length; offset += 16) {
        block.set(input.subarray(offset, offset + 16))
        var encrypted = encryptBlock(block, schedule)
        result.set(encrypted, offset)
      }
      return result
    }

    if (/cbc/.test(name)) {
      var prev = asBytes(iv)
      if (prev.length !== 16) throw new Error('Invalid IV length')
      for (var pos = 0; pos < input.length; pos += 16) {
        for (var i = 0; i < 16; i++) block[i] = input[pos + i] ^ prev[i]
        var cipher = encryptBlock(block, schedule)
        result.set(cipher, pos)
        prev = cipher
      }
      return result
    }

    if (/ctr/.test(name)) {
      var counter = asBytes(iv).slice()
      if (counter.length !== 16) throw new Error('Invalid IV length')
      for (var at = 0; at < input.length; at += 16) {
        var stream = encryptBlock(counter, schedule)
        for (var j = 0; j < 16 && at + j < input.length; j++) result[at + j] = input[at + j] ^ stream[j]
        for (var carry = 15; carry >= 0; carry--) {
          counter[carry] = (counter[carry] + 1) & 0xff
          if (counter[carry]) break
        }
      }
      return result
    }

    throw new Error('Unsupported cipher mode: ' + mode)
  }

  // ── RSA：实现 publicEncrypt({ padding: RSA_NO_PADDING }) ─────────────────
  function readTLV(buf, offset) {
    if (offset + 2 > buf.length) throw new Error('Invalid DER')
    var tag = buf[offset++]
    var length = buf[offset++]
    if (length & 0x80) {
      var count = length & 0x7f
      length = 0
      for (var i = 0; i < count; i++) length = length * 256 + buf[offset++]
    }
    return { tag: tag, start: offset, end: offset + length, next: offset + length }
  }

  function parsePublicKey(key) {
    var text = String(key)
    var begin = text.indexOf('-----BEGIN')
    var end = text.indexOf('-----END')
    if (begin >= 0 && end >= 0) {
      var firstLineEnd = text.indexOf('\n', begin)
      var body = text.slice(firstLineEnd + 1, end)
      text = body.replace(/[\s-]/g, '')
    }
    var der = bytesFromString(text, 'base64')
    var top = readTLV(der, 0)
    var alg = readTLV(der, top.start)
    var bitString = readTLV(der, alg.next)
    var rsa = readTLV(der, bitString.start + 1)
    var modulus = readTLV(der, rsa.start)
    var exponent = readTLV(der, modulus.next)
    function toBigInt(tlv) {
      var slice = der.subarray(tlv.start, tlv.end)
      var hex = ''
      for (var i = 0; i < slice.length; i++) hex += slice[i].toString(16).padStart(2, '0')
      return BigInt('0x' + hex)
    }
    // DER INTEGER 为正数时可能带前导 0x00，密钥字节数不能把它算进去
    var modulusBytes = modulus.end - modulus.start
    if (der[modulus.start] === 0) modulusBytes -= 1
    return { n: toBigInt(modulus), e: toBigInt(exponent), size: modulusBytes }
  }

  function modPow(base, exponent, modulus) {
    var result = 1n
    base %= modulus
    while (exponent > 0n) {
      if (exponent & 1n) result = (result * base) % modulus
      base = (base * base) % modulus
      exponent >>= 1n
    }
    return result
  }

  function rsaEncrypt(buffer, key) {
    var input = asBytes(buffer)
    var parsed = parsePublicKey(key)
    var size = Math.max(128, parsed.size)
    if (input.length > size) throw new Error('Data too large for RSA_NO_PADDING')
    var padded = new Uint8Array(size)
    padded.set(input, size - input.length)
    var value = 0n
    for (var i = 0; i < padded.length; i++) value = (value << 8n) | BigInt(padded[i])
    var encrypted = modPow(value, parsed.e, parsed.n)
    var output = new LXBuffer(size)
    for (var j = size - 1; j >= 0; j--) {
      output[j] = Number(encrypted & 0xffn)
      encrypted >>= 8n
    }
    return output
  }

  // ── MD5：同步接口，原版为 createHash('md5').update(str).digest('hex') ────
  function md5(data) {
    var input = ArrayBuffer.isView(data) || Array.isArray(data) ? asBytes(data) : utf8Bytes(String(data))
    var bytes = Array.prototype.slice.call(input)
    var bitLength = bytes.length * 8
    bytes.push(0x80)
    while (bytes.length % 64 !== 56) bytes.push(0)
    var buffer = new Uint8Array(bytes.length + 8)
    buffer.set(bytes)
    var view = new DataView(buffer.buffer)
    view.setUint32(buffer.length - 8, bitLength >>> 0, true)
    view.setUint32(buffer.length - 4, Math.floor(bitLength / 0x100000000), true)

    var shift = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
    ]
    var k = new Uint32Array(64)
    for (var j = 0; j < 64; j++) k[j] = Math.floor(Math.abs(Math.sin(j + 1)) * 0x100000000) >>> 0
    function rotate(value, amount) {
      return ((value << amount) | (value >>> (32 - amount))) >>> 0
    }
    var a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476

    for (var offset = 0; offset < buffer.length; offset += 64) {
      var m = new Uint32Array(16)
      for (var n = 0; n < 16; n++) m[n] = view.getUint32(offset + n * 4, true)
      var a = a0, b = b0, c = c0, d = d0
      for (var index = 0; index < 64; index++) {
        var f, g
        if (index < 16) { f = (b & c) | (~b & d); g = index }
        else if (index < 32) { f = (d & b) | (~d & c); g = (5 * index + 1) % 16 }
        else if (index < 48) { f = b ^ c ^ d; g = (3 * index + 5) % 16 }
        else { f = c ^ (b | ~d); g = (7 * index) % 16 }
        f = (f + a + k[index] + m[g]) >>> 0
        a = d; d = c; c = b
        b = (b + rotate(f, shift[index])) >>> 0
      }
      a0 = (a0 + a) >>> 0; b0 = (b0 + b) >>> 0; c0 = (c0 + c) >>> 0; d0 = (d0 + d) >>> 0
    }
    var digest = new Uint8Array(16)
    var digestView = new DataView(digest.buffer)
    digestView.setUint32(0, a0, true)
    digestView.setUint32(4, b0, true)
    digestView.setUint32(8, c0, true)
    digestView.setUint32(12, d0, true)
    return bytesToString(digest, 'hex')
  }

  // ── lx 全局对象 ──────────────────────────────────────────────────────────
  var lx = {
    EVENT_NAMES: EVENT_NAMES,
    version: '2.0.0',
    env: 'desktop',
    currentScriptInfo: {
      name: '',
      description: '',
      version: '',
      author: '',
      homepage: '',
      rawScript: '',
    },

    on: function (eventName, handler) {
      if (EVENT_NAME_LIST.indexOf(eventName) < 0) {
        return Promise.reject(new Error('The event is not supported: ' + eventName))
      }
      if (eventName === EVENT_NAMES.request) handlers.request = handler
      else return Promise.reject(new Error('The event is not supported: ' + eventName))
      return Promise.resolve()
    },

    send: function (eventName, data) {
      return new Promise(function (resolve, reject) {
        if (EVENT_NAME_LIST.indexOf(eventName) < 0) {
          return reject(new Error('The event is not supported: ' + eventName))
        }
        if (eventName === EVENT_NAMES.inited) {
          if (isInitedApi) return reject(new Error('Script is inited'))
          isInitedApi = true
          // 音源会在加载时解构 currentScriptInfo，必须原地合并
          Object.assign(lx.currentScriptInfo, data || {})
          void invoke('lx_inited', { info: data || {} })
          resolve()
        } else if (eventName === EVENT_NAMES.updateAlert) {
          if (isShowedUpdateAlert) return reject(new Error('The update alert can only be called once.'))
          isShowedUpdateAlert = true
          void invoke('lx_update_alert', { data: data || {} })
          resolve()
        } else {
          reject(new Error('Unknown event name: ' + eventName))
        }
      })
    },

    request: function (url, options, callback) {
      var opts = options || {}
      var headers = Object.assign({}, opts.headers || {})
      var body = null
      if (opts.body != null) {
        // 对象 body 要 JSON 序列化，不能直接 String（否则变成 [object Object]）
        var rawBody = opts.body
        if (typeof rawBody === 'string') body = rawBody
        else if (ArrayBuffer.isView(rawBody) || rawBody instanceof ArrayBuffer) body = LXBuffer.from(rawBody).toString('utf8')
        else body = JSON.stringify(rawBody)
      } else if (opts.form && typeof opts.form === 'object') {
        var pairs = []
        Object.keys(opts.form).forEach(function (key) {
          pairs.push(encodeURIComponent(key) + '=' + encodeURIComponent(opts.form[key]))
        })
        body = pairs.join('&')
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['Content-Type'] = 'application/x-www-form-urlencoded'
        }
      } else if (opts.formData && typeof opts.formData === 'object') {
        var boundary = '----LXForm' + Date.now().toString(16)
        var parts = []
        Object.keys(opts.formData).forEach(function (key) {
          var value = opts.formData[key]
          if (value && typeof value === 'object' && typeof value.value === 'string') {
            parts.push('--' + boundary + '\r\nContent-Disposition: form-data; name="' + key + '"; filename="' + (value.filename || key) + '"\r\n\r\n' + value.value + '\r\n')
          } else {
            parts.push('--' + boundary + '\r\nContent-Disposition: form-data; name="' + key + '"\r\n\r\n' + String(value) + '\r\n')
          }
        })
        parts.push('--' + boundary + '--\r\n')
        body = parts.join('')
        headers['Content-Type'] = 'multipart/form-data; boundary=' + boundary
      }

      var timeout = typeof opts.timeout === 'number' && opts.timeout > 0
        ? Math.min(opts.timeout, 60000)
        : 60000
      var args = {
        url: url,
        options: {
          method: opts.method || 'get',
          headers: headers,
          body: body,
          timeout: timeout,
        },
      }

      var cancelled = false
      var cancel = function () { cancelled = true }

      var send = function (attempt) {
        invoke('lx_request', args).then(function (resp) {
          if (cancelled) return
          var parsed = resp.body || ''
          try { parsed = JSON.parse(parsed) } catch (_) {}
          var response = {
            statusCode: resp.statusCode,
            statusMessage: resp.statusMessage || '',
            headers: resp.headers || {},
            bytes: typeof resp.bytes === 'number' ? resp.bytes : (resp.raw || []).length,
            raw: LXBuffer.from(resp.raw || []),
            body: parsed,
          }
          callback.call(lx, null, response, parsed)
        }).catch(function (err) {
          if (cancelled) return
          // 音源初始化常用并发请求，偶发网络抖动会整体失败
          if (attempt === 0) setTimeout(function () { send(1) }, 300)
          else callback.call(lx, String(err), null, null)
        })
      }
      send(0)
      return cancel
    },

    utils: {
      crypto: {
        aesEncrypt: aesEncrypt,
        rsaEncrypt: rsaEncrypt,
        randomBytes: function (size) {
          var bytes = new Uint8Array(size)
          crypto.getRandomValues(bytes)
          return LXBuffer.from(bytes)
        },
        md5: md5,
      },
      buffer: {
        from: function (value, encoding) { return LXBuffer.from(value, encoding) },
        bufToString: function (buf, format) { return LXBuffer.from(buf, 'binary').toString(format) },
      },
      zlib: {
        inflate: function (data) {
          return invoke('lx_zlib', { op: 'inflate', data: LXBuffer.from(data).toString('base64') })
            .then(function (result) { return LXBuffer.from(result, 'base64') })
        },
        deflate: function (data) {
          return invoke('lx_zlib', { op: 'deflate', data: LXBuffer.from(data).toString('base64') })
            .then(function (result) { return LXBuffer.from(result, 'base64') })
        },
      },
    },
  }

  window.lx = lx

  // 单沙箱复用：切换音源时重置一次性状态，等价于洛雪关闭旧音源窗口再新建
  window.__lxReset = function () {
    isInitedApi = false
    isShowedUpdateAlert = false
    handlers.request = null
    Object.assign(lx.currentScriptInfo, {
      name: '',
      description: '',
      version: '',
      author: '',
      homepage: '',
      rawScript: '',
    })
  }

  window.__lxDispatch = function (key, source, action, info) {
    var task = handlers.request
      ? handlers.request.call(lx, { source: source, action: action, info: info })
      : Promise.reject(new Error('音源未注册 lx.on("request")'))

    Promise.resolve(task).then(function (result) {
      return invoke('lx_result', {
        key: key,
        result: { source: source, action: action, data: result === undefined ? null : result },
      })
    }).catch(function (err) {
      return invoke('lx_result', {
        key: key,
        result: { error: String((err && err.message) || err) },
      })
    })
  }

  function notifyReady() {
    invoke('lx_ready').catch(function () {
      setTimeout(notifyReady, 100)
    })
  }
  notifyReady()
})()
