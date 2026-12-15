// 音源管理：列表、启用/停用、在线导入、更新检查与解析测试。
// 与播放链路的耦合只有三处（清空解析缓存、重置熔断、清空 B站兜底信息），
// 由 App.vue 以回调传入，避免这里反向依赖 usePlayer。
import { computed, ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { ask } from '@tauri-apps/plugin-dialog'
import { friendlyError, normalizeMusicUrl, pickQuality } from './utils'

const SOURCE_UPDATE_CHECK_AT = 'any-music-source-update-at'

export function useSource({ getTrack, clearResolved, resetHealth, clearBiliFallback, showError, restartSandbox }) {
  const sourceInfo = ref(null)
  const sourceResult = ref('')
  const apiList = ref([])
  // 在线导入音源的可更新状态：{ id, name, version }
  const sourceUpdates = ref([])
  const updatingSourceId = ref('')
  const checkingSourceUpdates = ref(false)
  // 行内单独检查更新时记录正在检查的音源，按钮只在这一行显示「检查中」
  const checkingSourceId = ref('')
  const activeId = ref(null)
  const onlineUrl = ref('')
  const importingOnline = ref(false)
  const pendingRemoveId = ref(null)
  // 「修改音源地址」行内编辑：editingId 为正在编辑的音源，editingUrl 为输入框内容
  const editingId = ref('')
  const editingUrl = ref('')
  const savingSourceUrl = ref(false)

  const pendingSourceUpdates = new Map()
  let sourceUpdateChecking = false
  let pendingRemoveTimer = null
  // 音源测试请求序号：快速切换音源时只显示最后一次测试结果
  let sourceTestSeq = 0

  // 音源运行期的报错只存在后端，进设置页时补显示一次，方便判断脚本是否可用
  async function refreshSourceError() {
    if (sourceResult.value) return
    const err = await invoke('get_source_error').catch(() => null)
    if (err) sourceResult.value = '音源最近报错：' + err
  }

  async function waitForSource(meta) {
    sourceInfo.value = { ...meta }
    sourceResult.value = '音源正在加载…'
    // 初始化要先取令牌再拉配置后执行脚本，桌面和 Android 都要经历两次网络往返；
    // 真实错误由 get_source_error 立刻返回，放宽上限只影响“脚本静默卡住”这一种情况
    const tries = 200
    for (let i = 0; i < tries; i++) {
      const initError = await invoke('get_source_error')
      if (initError) {
        sourceResult.value = '音源加载失败：' + initError
        return false
      }
      const inited = await invoke('get_source_info')
      if (inited) {
        sourceInfo.value = { ...meta, ...inited }
        // 初始化成功是正常状态，无需常驻提示
        sourceResult.value = ''
        return true
      }
      // 3 秒仍未就绪说明网络偏慢，改文案避免看起来像卡死
      if (i === 60) sourceResult.value = '音源仍在加载，网络较慢…'
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    sourceResult.value = '音源加载超时，请检查脚本或重试'
    return false
  }

  // 启动时恢复上次启用的音源
  async function loadSources() {
    apiList.value = await invoke('get_api_list')
    const saved = await invoke('get_saved_source')
    if (saved) {
      activeId.value = saved.id
      await waitForSource(saved)
    }
  }

  async function activateApi(id) {
    // 切换音源时取消可能残留的删除确认态
    clearPendingRemove()
    // 每次激活都换一个干净的 Worker：脚本死循环后旧 Worker 已无法响应，
    // 这是用户“重新启用音源”能恢复的唯一途径
    try {
      await restartSandbox?.()
    } catch (_) {}
    try {
      const meta = await invoke('set_api', { id })
      activeId.value = id
      clearResolved()
      // 换了音源就重置熔断计数，避免新音源被旧状态误伤
      resetHealth()
      const ready = await waitForSource(meta)
      // 切换并初始化成功后自动测试一次解析，让用户立刻看到新音源是否可用
      if (ready) await testSource()
    } catch (e) {
      sourceResult.value = '切换音源失败：' + friendlyError(e)
    }
  }

  // 点击已启用的音源可取消勾选：脚本保留，只停用当前音源
  async function toggleApi(id) {
    if (activeId.value !== id) {
      await activateApi(id)
      return
    }
    clearPendingRemove()
    try {
      await invoke('deactivate_api')
      activeId.value = null
      sourceInfo.value = null
      clearResolved()
      resetHealth()
      sourceResult.value = '已停用音源'
    } catch (e) {
      sourceResult.value = '停用音源失败：' + friendlyError(e)
    }
  }

  async function importOnline() {
    const url = onlineUrl.value.trim()
    if (!/^https?:\/\//.test(url)) {
      sourceResult.value = '请输入以 http:// 或 https:// 开头的音源地址'
      return
    }
    importingOnline.value = true
    sourceResult.value = '正在下载音源…'
    try {
      const code = await invoke('fetch_source', { url })
      if (!code.trim()) throw new Error('下载内容为空')
      const name = url.split('/').pop()?.split('?')[0] || 'online-source'
      const info = await invoke('inspect_source', { code })
      const domains = Array.isArray(info?.connect) ? info.connect : []
      const scope = domains.length ? domains.join('、') : '未声明 @connect（允许访问任意公网域名）'
      const hash = String(info?.codeHash || '').slice(0, 12) || '未知'
      const sameName = apiList.value.find(item => item.name === (info?.name || name))
      const changed = sameName?.codeHash && sameName.codeHash !== info?.codeHash
      const lines = [
        `名称：${info?.name || name}`,
        `版本：${info?.version || '未声明'}`,
        `作者：${info?.author || '未声明'}`,
        `访问域名：${scope}`,
        `脚本哈希：${hash}${changed ? '（同名音源内容已变化）' : ''}`,
        '',
        '导入后该音源脚本会在隔离环境中运行，并按上面列出的域名联网。确认继续？',
      ]
      // Android 上系统弹窗不跟随应用语言，按钮文案显式指定中文
      if (!(await ask(lines.join('\n'), { title: '确认导入音源', kind: 'info', okLabel: '导入', cancelLabel: '取消' }))) return
      const result = await invoke('import_api', { code, name, sourceUrl: url })
      apiList.value = result.apiList
      onlineUrl.value = ''
      await activateApi(result.apiInfo.id)
    } catch (e) {
      sourceResult.value = '在线导入失败：' + friendlyError(e)
    } finally {
      importingOnline.value = false
    }
  }

  // 启动后自动检查在线导入的音源是否有新脚本；不弹窗，只在音源名称后显示“可更新”。
  // 手动检查改成了行内按钮（checkSourceUpdateOne），这里只保留 12 小时的自动检查
  async function checkSourceUpdates() {
    if (sourceUpdateChecking) return
    const targets = apiList.value.filter(item => item.sourceUrl)
    if (!targets.length) return
    try {
      const last = Number(localStorage.getItem(SOURCE_UPDATE_CHECK_AT) || 0)
      if (Date.now() - last < 12 * 60 * 60 * 1000) return
    } catch (_) {}
    sourceUpdateChecking = true
    checkingSourceUpdates.value = true
    const updates = []
    let checked = false
    try {
      for (const item of targets) {
        try {
          const code = await invoke('fetch_source', { url: item.sourceUrl })
          const meta = await invoke('inspect_source', { code })
          const hash = String(meta?.codeHash || '')
          checked = true
          if (!hash || hash === item.codeHash) continue
          pendingSourceUpdates.set(item.id, { code })
          updates.push({ id: item.id, name: meta?.name || item.name, version: meta?.version || '' })
        } catch (_) {
          // 单个音源检查失败不影响其他音源，下次启动再试
        }
      }
    } finally {
      sourceUpdates.value = updates
      // 全部请求都失败时不记录时间，避免离线一次后 12 小时内不再检查
      if (checked) {
        try {
          localStorage.setItem(SOURCE_UPDATE_CHECK_AT, String(Date.now()))
        } catch (_) {}
      }
      sourceUpdateChecking = false
      checkingSourceUpdates.value = false
    }
  }

  // 点击“可更新”后只替换已保存的脚本；不在这里执行新脚本
  async function applySourceUpdate(id) {
    const pending = pendingSourceUpdates.get(id)
    if (!pending || updatingSourceId.value) return
    updatingSourceId.value = id
    try {
      const result = await invoke('update_api', { id, code: pending.code, sourceUrl: null })
      apiList.value = result.apiList
      pendingSourceUpdates.delete(id)
      sourceUpdates.value = sourceUpdates.value.filter(item => item.id !== id)
      const name = result.apiInfo?.name || '音源'
      const version = result.apiInfo?.version ? ` v${result.apiInfo.version}` : ''
      sourceResult.value = id === activeId.value
        ? `音源「${name}」已更新${version}，重启或重新切换音源后生效`
        : `音源「${name}」已更新${version}`
    } catch (e) {
      sourceResult.value = '更新音源失败：' + friendlyError(e)
    } finally {
      updatingSourceId.value = ''
    }
  }

  // 单个音源的检查更新：只查这一行保存的地址，结果直接落在音源状态行
  async function checkSourceUpdateOne(id) {
    const item = apiList.value.find(entry => entry.id === id)
    if (!item) return
    if (!item.sourceUrl) {
      sourceResult.value = '该音源没有保存导入地址，无法检查更新'
      return
    }
    if (checkingSourceUpdates.value) return
    checkingSourceUpdates.value = true
    checkingSourceId.value = id
    sourceResult.value = `正在检查「${item.name}」的更新…`
    try {
      const code = await invoke('fetch_source', { url: item.sourceUrl })
      const meta = await invoke('inspect_source', { code })
      const hash = String(meta?.codeHash || '')
      const dropPending = () => {
        pendingSourceUpdates.delete(id)
        sourceUpdates.value = sourceUpdates.value.filter(entry => entry.id !== id)
      }
      if (!hash || hash === item.codeHash) {
        dropPending()
        sourceResult.value = `「${item.name}」已是最新脚本`
        return
      }
      pendingSourceUpdates.set(id, { code })
      if (!sourceUpdates.value.some(entry => entry.id === id)) {
        sourceUpdates.value = [
          ...sourceUpdates.value,
          { id, name: meta?.name || item.name, version: meta?.version || '' },
        ]
      }
      sourceResult.value = `「${item.name}」有新版本，点击行内「可更新」应用`
    } catch (e) {
      sourceResult.value = '检查音源更新失败：' + friendlyError(e)
    } finally {
      checkingSourceUpdates.value = false
      checkingSourceId.value = ''
    }
  }

  // 「修改」：行内编辑音源地址，保存时重新下载脚本并替换（启用状态与位置不变）
  function startEditSource(id) {
    const item = apiList.value.find(entry => entry.id === id)
    if (!item) return
    clearPendingRemove()
    editingId.value = id
    editingUrl.value = item.sourceUrl || ''
    sourceResult.value = ''
  }

  function setEditingUrl(value) {
    editingUrl.value = value
  }

  function cancelEditSource() {
    editingId.value = ''
    editingUrl.value = ''
  }

  async function saveSourceUrl(id) {
    const url = editingUrl.value.trim()
    if (!/^https?:\/\//.test(url)) {
      sourceResult.value = '请输入以 http:// 或 https:// 开头的音源地址'
      return
    }
    if (savingSourceUrl.value) return
    savingSourceUrl.value = true
    sourceResult.value = '正在下载音源…'
    try {
      const code = await invoke('fetch_source', { url })
      if (!code.trim()) throw new Error('下载内容为空')
      const info = await invoke('inspect_source', { code })
      const domains = Array.isArray(info?.connect) ? info.connect : []
      const lines = [
        `名称：${info?.name || '未声明'}`,
        `版本：${info?.version || '未声明'}`,
        `访问域名：${domains.length ? domains.join('、') : '未声明 @connect（允许访问任意公网域名）'}`,
        '',
        '保存后会用新脚本替换当前音源，启用状态不变；正在播放的歌曲需重新切换音源后生效。确认继续？',
      ]
      if (!(await ask(lines.join('\n'), { title: '确认修改音源地址', kind: 'info', okLabel: '保存', cancelLabel: '取消' }))) {
        sourceResult.value = ''
        return
      }
      const result = await invoke('update_api', { id, code, sourceUrl: url })
      apiList.value = result.apiList
      pendingSourceUpdates.delete(id)
      sourceUpdates.value = sourceUpdates.value.filter(item => item.id !== id)
      editingId.value = ''
      editingUrl.value = ''
      const name = result.apiInfo?.name || '音源'
      sourceResult.value = `音源「${name}」的地址与脚本已更新，重启或重新切换音源后生效`
    } catch (e) {
      sourceResult.value = '修改音源地址失败：' + friendlyError(e)
    } finally {
      savingSourceUrl.value = false
    }
  }

  // 删除音源需要二次确认：首次点击只进入确认态，3 秒内再次点击才真正删除
  function clearPendingRemove() {
    clearTimeout(pendingRemoveTimer)
    pendingRemoveId.value = null
  }

  function requestRemoveApi(id) {
    if (pendingRemoveId.value !== id) {
      clearPendingRemove()
      pendingRemoveId.value = id
      pendingRemoveTimer = setTimeout(clearPendingRemove, 3000)
      return
    }
    clearPendingRemove()
    void removeApi(id)
  }

  async function removeApi(id) {
    try {
      apiList.value = await invoke('remove_api', { ids: [id] })
      pendingSourceUpdates.delete(id)
      sourceUpdates.value = sourceUpdates.value.filter(item => item.id !== id)
      if (activeId.value === id) {
        activeId.value = null
        sourceInfo.value = null
        sourceResult.value = '已删除当前音源'
        clearResolved()
        clearBiliFallback()
      }
    } catch (e) {
      showError('删除音源失败：' + friendlyError(e))
    }
  }

  const sourceStatusLabel = computed(() => {
    if (!activeId.value) return ''
    return sourceInfo.value ? '已启用' : '加载中'
  })

  async function testSource() {
    const seq = ++sourceTestSeq
    const track = getTrack()
    // 切换音源时自动测试；没有可测的歌曲就静默跳过，不打扰用户
    if (!track || !['kw', 'wy'].includes(track.source) || !sourceInfo.value) return
    sourceResult.value = '正在测试音源解析…'
    let timer
    try {
      const quality = pickQuality(track)
      // 直接走音源脚本，避免酷我直连成功掩盖音源本身的问题
      const result = await Promise.race([
        invoke('source_request', {
          action: 'musicUrl',
          info: { type: quality, musicInfo: track },
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('音源测试超时')), 8000)
        }),
      ])
      if (seq !== sourceTestSeq) return
      if (result?.error) throw new Error(String(result.error))
      const parsed = normalizeMusicUrl(result?.data ?? result)
      if (!parsed.url) throw new Error('音源未返回播放地址')
      // 和播放共用同一套地址归一化，避免测试成功但实际播放被拦截
      await invoke('resolve_audio_url', { url: parsed.url })
      const label = parsed.quality || quality
      sourceResult.value = label ? `音源解析成功（${label}）` : '音源解析成功'
    } catch (e) {
      if (seq !== sourceTestSeq) return
      sourceResult.value = '音源解析失败：' + friendlyError(e)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    sourceResult,
    apiList,
    sourceUpdates,
    updatingSourceId,
    checkingSourceUpdates,
    checkingSourceId,
    activeId,
    onlineUrl,
    importingOnline,
    pendingRemoveId,
    editingId,
    editingUrl,
    savingSourceUrl,
    sourceStatusLabel,
    refreshSourceError,
    loadSources,
    toggleApi,
    importOnline,
    startEditSource,
    setEditingUrl,
    cancelEditSource,
    saveSourceUrl,
    checkSourceUpdates,
    checkSourceUpdateOne,
    applySourceUpdate,
    requestRemoveApi,
  }
}
