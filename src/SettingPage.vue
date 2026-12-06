<script setup>
defineProps({
  appVersion: { type: String, default: '' },
  apiList: { type: Array, default: () => [] },
  activeId: { type: String, default: null },
  pendingRemoveId: { type: String, default: null },
  sourceStatusLabel: { type: String, default: '' },
  sourceInfo: { type: Object, default: null },
  sourceResult: { type: String, default: '' },
  testingSource: { type: Boolean, default: false },
  onlineUrl: { type: String, default: '' },
  importingOnline: { type: Boolean, default: false },
  settings: { type: Object, required: true },
  current: { type: Object, default: null },
  syncStatus: { type: String, default: '' },
  syncing: { type: Boolean, default: false },
  // 音源操作
  activateApi: { type: Function, required: true },
  requestRemoveApi: { type: Function, required: true },
  importOnline: { type: Function, required: true },
  testSource: { type: Function, required: true },
  updateSetting: { type: Function, required: true },
  // 云同步
  syncConfigReady: { type: Function, required: true },
  syncUrl: { type: Function, required: true },
  backupToCloud: { type: Function, required: true },
  restoreFromCloud: { type: Function, required: true },
  openSyncModal: { type: Function, required: true },
})
defineEmits(['update:onlineUrl'])

// 菜单栏歌词只在 macOS 提供，其他平台隐藏该开关
const isMac = document.documentElement.dataset.os === 'macos'
</script>

<template>
  <div class="setting">
    <dl>
      <dt>音源</dt>
      <dd>
        <div v-for="api in apiList" :key="api.id" class="api-row" :class="{ active: api.id === activeId }">
          <label class="lx-check">
            <input
              type="radio"
              name="apiSource"
              :value="api.id"
              :checked="api.id === activeId"
              @change="activateApi(api.id)"
            />
            <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
            <span class="lx-check-label">
              {{ api.name }}
              <span v-if="api.version" class="lx-check-desc">{{ /^\d/.test(api.version) ? `v${api.version}` : api.version }}</span>
              <span v-if="api.codeHash" class="lx-check-desc">{{ api.codeHash.slice(0, 8) }}</span>
              <span v-if="api.id === activeId && sourceStatusLabel" class="lx-check-status">[{{ sourceStatusLabel }}]</span>
              <span v-if="api.connect?.length" class="lx-check-desc">域名：{{ api.connect.join('、') }}</span>
              <span v-else class="lx-check-desc">未声明域名（兼容模式）</span>
            </span>
          </label>
          <button
            class="api-remove"
            :class="{ confirming: pendingRemoveId === api.id }"
            type="button"
            :title="pendingRemoveId === api.id ? '再次点击确认删除' : '删除'"
            @click.stop="requestRemoveApi(api.id)"
          >
            <span v-if="pendingRemoveId === api.id">确认删除</span>
            <svg v-else class="icon" viewBox="0 0 212.982 212.982" aria-hidden="true"><use href="#icon-delete" /></svg>
          </button>
        </div>
        <div class="import-row">
          <input
            class="lx-input"
            type="url"
            placeholder="音源脚本地址（http/https）"
            :value="onlineUrl"
            :disabled="importingOnline"
            @input="$emit('update:onlineUrl', $event.target.value)"
            @keyup.enter="importOnline"
          />
          <button class="lx-btn" type="button" :disabled="importingOnline || !onlineUrl.trim()" @click="importOnline">{{ importingOnline ? '导入中…' : '在线导入' }}</button>
        </div>
        <div class="source-tools">
          <button class="lx-btn" v-if="sourceInfo" type="button" :disabled="testingSource || !current" @click="testSource">{{ testingSource ? '解析中…' : '测试当前歌曲' }}</button>
        </div>
        <p class="hint">音频解析依赖第三方音源脚本，兼容洛雪音乐（LX Music）脚本格式；来源由第三方提供，使用前请确认可信。</p>
        <p v-if="sourceResult" class="source-result">{{ sourceResult }}</p>
      </dd>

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
      </dd>

      <dt>数据同步</dt>
      <dd>
        <template v-if="syncConfigReady()">
          <div class="sync-head">
            <span class="sync-label">云端</span>
            <span class="sync-url">{{ syncUrl() }}</span>
          </div>
          <div class="source-tools">
            <button class="lx-btn" type="button" :disabled="syncing" @click="backupToCloud">备份到云端</button>
            <button class="lx-btn" type="button" :disabled="syncing" @click="restoreFromCloud">从云端恢复</button>
            <button class="lx-btn" type="button" @click="openSyncModal">设置</button>
          </div>
        </template>
        <template v-else>
          <p class="hint">用坚果云在多台设备间手动同步，软件不会在后台自动同步。</p>
          <div class="source-tools">
            <button class="lx-btn" type="button" @click="openSyncModal">配置</button>
          </div>
        </template>
        <p v-if="syncStatus" class="source-result">{{ syncStatus }}</p>
      </dd>

      <dt>关于</dt>
      <dd>
        <div class="setting-row"><span class="setting-label">名称</span><span class="setting-value">Any Music</span></div>
        <div class="setting-row"><span class="setting-label">版本</span><span class="setting-value">{{ appVersion }}</span></div>
        <div class="setting-row"><span class="setting-label">说明</span><span class="setting-value">简洁稳定的桌面音乐播放器，兼容洛雪音乐（LX Music）第三方音源脚本</span></div>
        <div class="setting-row"><span class="setting-label">作者</span><span class="setting-value">诗和远方</span></div>
        <div class="setting-row"><span class="setting-label">词库</span><span class="setting-value">搜索联想歌曲数据来自 OpenKG《网易云音乐知识图谱和音乐推荐系统》（马欣尹、沈永亮、方共凡，CC-BY，data.openkg.cn）</span></div>
      </dd>
    </dl>
  </div>
</template>
