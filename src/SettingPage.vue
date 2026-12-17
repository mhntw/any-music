<script setup>
import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
import { friendlyError } from './utils'
import SourceSettings from './SourceSettings.vue'

defineProps({
  appVersion: { type: String, default: '' },
  // 音源区块的状态与操作，见 SourceSettings.vue
  source: { type: Object, required: true },
  sourceActions: { type: Object, required: true },
  settings: { type: Object, required: true },
  syncStatus: { type: String, default: '' },
  syncing: { type: Boolean, default: false },
  updateSetting: { type: Function, required: true },
  // 云同步
  syncConfigReady: { type: Function, required: true },
  syncUrl: { type: Function, required: true },
  backupToCloud: { type: Function, required: true },
  restoreFromCloud: { type: Function, required: true },
  openSyncModal: { type: Function, required: true },
})

// 菜单栏歌词只在 macOS 提供，其他平台隐藏该开关
const isMac = document.documentElement.dataset.os === 'macos'
// Android 的音源脚本跑在主 WebView 的 Worker 里（见 sourceSandbox.js），
// 只有本地音乐/下载管理和云同步不适用，音源区块照常显示
const isAndroid = document.documentElement.dataset.os === 'android'

function openSourceRepo() {
  void invoke('open_external_url', { url: 'https://github.com/mhntw/somemusic' }).catch(() => {})
}

// 检查更新：查 GitHub 最新发布版本，有新版时给出与本机平台匹配的安装包直链，不在应用内静默下载安装
const checkingUpdate = ref(false)
const updateStatus = ref('')
const updateUrl = ref('')

async function checkAppUpdate() {
  if (checkingUpdate.value) return
  checkingUpdate.value = true
  updateStatus.value = '正在检查更新…'
  updateUrl.value = ''
  try {
    const info = await invoke('check_app_update')
    if (info.hasUpdate) {
      updateStatus.value = `发现新版本 ${info.latest}`
      updateUrl.value = info.url || ''
    } else if (info.latest) {
      updateStatus.value = '已是最新'
    } else {
      updateStatus.value = '暂无发布版本'
    }
  } catch (err) {
    // 原始报错常是英文的 reqwest 文本，转成可读说明
    updateStatus.value = friendlyError(err, '检查更新失败')
  } finally {
    checkingUpdate.value = false
  }
}

function openUpdatePage() {
  if (!updateUrl.value) return
  void invoke('open_external_url', { url: updateUrl.value }).catch(() => {})
}
</script>

<template>
  <div class="setting">
    <dl>
      <SourceSettings :source="source" :actions="sourceActions" />

      <dt>界面</dt>
      <dd>
        <label class="lx-check" v-if="isMac">
          <input
            type="checkbox"
            :checked="settings.trayLyric"
            @change="updateSetting('trayLyric', $event.target.checked)"
          />
          <span class="lx-check-box"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
          <span class="lx-check-label">菜单栏歌词<span class="lx-check-desc">macOS 菜单栏显示当前歌词</span></span>
        </label>
        <label class="lx-check">
          <input
            type="checkbox"
            :checked="settings.coverBackground"
            @change="updateSetting('coverBackground', $event.target.checked)"
          />
          <span class="lx-check-box"><svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
          <span class="lx-check-label">封面动态背景<span class="lx-check-desc">跟随封面颜色渐变背景</span></span>
        </label>
      </dd>

      <!-- 云同步依赖桌面端的设置流程，Android 版暂不提供 -->
      <template v-if="!isAndroid">
      <dt>云同步</dt>
      <dd>
        <template v-if="syncConfigReady()">
          <div class="sync-head">
            <span class="sync-label">云端</span>
            <span class="sync-url">{{ syncUrl() }}</span>
          </div>
          <div class="source-tools">
            <button class="lx-text-btn" type="button" :disabled="syncing" @click="backupToCloud">备份到云端</button>
            <button class="lx-text-btn" type="button" :disabled="syncing" @click="restoreFromCloud">从云端恢复</button>
            <button class="lx-text-btn" type="button" @click="openSyncModal">同步配置</button>
          </div>
        </template>
        <template v-else>
          <p class="hint">用坚果云在多台设备间手动备份与恢复，软件不会在后台自动同步。</p>
          <div class="source-tools">
            <button class="lx-text-btn" type="button" @click="openSyncModal">同步配置</button>
          </div>
        </template>
        <p class="hint">备份内容包含喜欢的音乐、设置、搜索历史、最近播放和上次播放；不含下载记录、本地音乐和第三方音源脚本。</p>
        <p v-if="syncStatus" class="source-result">{{ syncStatus }}</p>
      </dd>
      </template>

      <dt>关于</dt>
      <dd>
        <div class="setting-row"><span class="setting-label">名称</span><span class="setting-value">Some Music</span></div>
        <div class="setting-row">
          <span class="setting-label">版本</span>
          <span class="setting-value">
            {{ appVersion }}
            <button class="lx-text-btn version-check" type="button" :disabled="checkingUpdate" @click="checkAppUpdate">{{ checkingUpdate ? '检查中…' : '检查更新' }}</button>
            <span v-if="updateStatus" class="version-status">{{ updateStatus }}</span>
            <a v-if="updateUrl" class="repo-link version-link" href="#" @click.prevent="openUpdatePage">下载安装包</a>
          </span>
        </div>
        <div class="setting-row"><span class="setting-label">说明</span><span class="setting-value">简洁稳定的音乐播放器，兼容洛雪音乐（LX Music）自定义源脚本格式</span></div>
        <div class="setting-row"><span class="setting-label">作者</span><span class="setting-value">诗和远方</span></div>
        <div class="setting-row"><span class="setting-label">源码</span><a class="setting-value repo-link" href="https://github.com/mhntw/somemusic" @click.prevent="openSourceRepo">github.com/mhntw/somemusic</a></div>
        <div class="about-legal">
          <h3>免责声明</h3>
          <p>本软件是本地音乐播放工具，不运营任何内容服务，不存储、不分发音频文件；用户下载的内容仅保存在其本机。搜索功能与歌曲信息（歌名、歌手、专辑、封面、歌词）来自第三方平台的公开接口。播放地址由用户自行导入并启用的第三方音源脚本解析；未启用脚本时，程序会访问其他公开可用的第三方接口获取音频流，访问方式与在浏览器中打开对应网页等价。所有音乐作品的著作权归原作者及权利人所有，本软件与上述平台无关联、合作或授权关系，不对第三方内容的合法性、准确性或可用性作出保证。第三方音源脚本可执行代码并访问网络，请仅使用可信来源。请在遵守所在地法律法规的前提下使用本软件，支持正版；下载的内容请勿传播或用于商业用途，使用风险由使用者自行承担。</p>
        </div>
      </dd>
    </dl>
  </div>
</template>
