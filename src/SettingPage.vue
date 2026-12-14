<script setup>
import { ref } from 'vue'
import { invoke } from '@tauri-apps/api/core'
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
  void invoke('open_external_url', { url: 'https://github.com/mhntw/any-music' }).catch(() => {})
}

// 检查更新：只查 GitHub 最新发布版本，有新版时给出下载页，不在应用内静默下载安装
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
      updateStatus.value = `发现新版本 ${info.latest}（当前 ${info.current}）`
      updateUrl.value = info.url || ''
    } else if (info.latest) {
      updateStatus.value = `已是最新版本 ${info.current}`
    } else {
      updateStatus.value = '暂未找到发布版本'
    }
  } catch (err) {
    updateStatus.value = String(err)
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
        <div class="setting-row"><span class="setting-label">名称</span><span class="setting-value">Any Music</span></div>
        <div class="setting-row">
          <span class="setting-label">版本</span>
          <span class="setting-value">
            {{ appVersion }}
            <button class="lx-text-btn version-check" type="button" :disabled="checkingUpdate" @click="checkAppUpdate">{{ checkingUpdate ? '检查中…' : '检查更新' }}</button>
          </span>
        </div>
        <p v-if="updateStatus" class="hint">
          {{ updateStatus }}
          <a v-if="updateUrl" class="repo-link" href="#" @click.prevent="openUpdatePage">前往下载</a>
        </p>
        <div class="setting-row"><span class="setting-label">说明</span><span class="setting-value">简洁稳定的音乐播放器，兼容洛雪音乐（LX Music）自定义源脚本格式</span></div>
        <div class="setting-row"><span class="setting-label">作者</span><span class="setting-value">诗和远方</span></div>
        <div class="setting-row"><span class="setting-label">源码</span><a class="setting-value repo-link" href="https://github.com/mhntw/any-music" @click.prevent="openSourceRepo">github.com/mhntw/any-music</a></div>
        <div class="about-legal">
          <h3>免责声明</h3>
          <p>本软件仅为工具软件，提供音乐搜索、播放与下载等功能，不运营内容服务；除用户主动下载到本地的文件外，不存储、不传播音频内容。音乐内容均来自第三方平台、用户自行导入的音源脚本或用户本地文件，著作权归原作者及相关权利人所有。本软件与相关平台无关联、合作或授权关系，不对第三方内容的合法性、完整性、准确性或可用性作出保证，亦不承担相关责任。第三方音源脚本可能访问网络或执行代码，请仅使用可信来源，并自行承担相关风险。用户下载的内容请勿传播或用于商业用途。因使用本软件引起的任何著作权争议、纠纷或损失，由用户自行承担。请在遵守您所在国家或地区法律法规的前提下使用本软件，并支持正版音乐。</p>
        </div>
      </dd>
    </dl>
  </div>
</template>
