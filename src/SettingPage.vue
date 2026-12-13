<script setup>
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
          <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
          <span class="lx-check-label">菜单栏歌词<span class="lx-check-desc">macOS 菜单栏显示当前歌词</span></span>
        </label>
        <label class="lx-check">
          <input
            type="checkbox"
            :checked="settings.coverBackground"
            @change="updateSetting('coverBackground', $event.target.checked)"
          />
          <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
          <span class="lx-check-label">封面动态背景<span class="lx-check-desc">跟随封面颜色渐变背景</span></span>
        </label>
        <template v-if="!isAndroid">
        <label class="lx-check">
          <input
            type="checkbox"
            :checked="settings.showLocal"
            @change="updateSetting('showLocal', $event.target.checked)"
          />
          <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
          <span class="lx-check-label">显示本地音乐<span class="lx-check-desc">在侧栏显示本地音乐入口</span></span>
        </label>
        <label class="lx-check">
          <input
            type="checkbox"
            :checked="settings.showDownloads"
            @change="updateSetting('showDownloads', $event.target.checked)"
          />
          <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
          <span class="lx-check-label">显示下载管理<span class="lx-check-desc">在侧栏显示下载管理入口</span></span>
        </label>
        </template>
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
            <button class="lx-text-btn" type="button" @click="openSyncModal">同步设置</button>
          </div>
        </template>
        <template v-else>
          <p class="hint">用坚果云在多台设备间手动同步，软件不会在后台自动同步。</p>
          <div class="source-tools">
            <button class="lx-text-btn" type="button" @click="openSyncModal">同步设置</button>
          </div>
        </template>
        <p v-if="syncStatus" class="source-result">{{ syncStatus }}</p>
      </dd>
      </template>

      <dt>关于</dt>
      <dd>
        <div class="setting-row"><span class="setting-label">名称</span><span class="setting-value">Any Music</span></div>
        <div class="setting-row"><span class="setting-label">版本</span><span class="setting-value">{{ appVersion }}</span></div>
        <div class="setting-row"><span class="setting-label">说明</span><span class="setting-value">简洁稳定的音乐播放器，兼容洛雪音乐音源脚本</span></div>
        <div class="setting-row"><span class="setting-label">作者</span><span class="setting-value">诗和远方</span></div>
        <div class="setting-row"><span class="setting-label">源码</span><span class="setting-value">github.com/mhntw/any-music</span></div>
        <div class="about-legal">
          <h3>免责声明</h3>
          <p>本软件仅为工具软件，提供音乐搜索、播放与下载等功能，不运营内容服务；除用户主动下载到本地的文件外，不存储、不传播音频内容。音乐内容均来自第三方平台或用户自行导入的音源脚本，著作权归原作者及相关权利人所有。本软件与相关平台无关联、合作或授权关系，不对第三方内容的合法性、完整性、准确性或可用性作出保证，亦不承担相关责任。第三方音源脚本可能访问网络或执行代码，请仅使用可信来源，并自行承担相关风险。用户下载的内容请勿传播或用于商业用途。因使用本软件引起的任何著作权争议、纠纷或损失，由用户自行承担。请在遵守您所在国家或地区法律法规的前提下使用本软件，并支持正版音乐。</p>
        </div>
      </dd>
    </dl>
  </div>
</template>
