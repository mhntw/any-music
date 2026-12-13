<script setup>
// 设置页的「音源」区块：只负责展示与转发操作，
// 状态与逻辑都在 App.vue 的 useSource 里，通过 source/actions 两个对象传入
const props = defineProps({
  source: { type: Object, required: true },
  actions: { type: Object, required: true },
})

function sourceUpdateOf(id) {
  return props.source.updates.find(item => item.id === id)
}
</script>

<template>
  <dt>音源</dt>
  <dd>
    <div v-for="api in source.list" :key="api.id" class="api-row" :class="{ active: api.id === source.activeId }">
      <label class="lx-check">
        <input
          type="checkbox"
          :checked="api.id === source.activeId"
          @change="actions.toggle(api.id)"
        />
        <span class="lx-check-box"><svg class="icon" viewBox="0 32 448 448" aria-hidden="true"><use href="#icon-check-true" /></svg></span>
        <span class="lx-check-label">
          {{ api.name }}
          <span v-if="api.version" class="lx-check-desc">{{ /^\d/.test(api.version) ? `v${api.version}` : api.version }}</span>
          <span v-if="api.codeHash" class="lx-check-desc">{{ api.codeHash.slice(0, 8) }}</span>
          <span v-if="api.id === source.activeId && source.statusLabel" class="lx-check-status">[{{ source.statusLabel }}]</span>
          <span v-if="api.connect?.length" class="lx-check-desc">域名：{{ api.connect.join('、') }}</span>
          <span v-else class="lx-check-desc">未声明域名（兼容模式）</span>
          <button
            v-if="sourceUpdateOf(api.id)"
            class="source-update-badge"
            type="button"
            :disabled="source.updatingId === api.id"
            @click.stop.prevent="actions.applyUpdate(api.id)"
          >{{ source.updatingId === api.id ? '更新中…' : '可更新' }}</button>
        </span>
      </label>
      <button
        class="api-remove"
        :class="{ confirming: source.pendingRemoveId === api.id }"
        type="button"
        aria-label="删除音源"
        @click.stop="actions.remove(api.id)"
      >
        <span v-if="source.pendingRemoveId === api.id">确认删除</span>
        <svg v-else class="icon" viewBox="0 0 212.982 212.982" aria-hidden="true"><use href="#icon-delete" /></svg>
      </button>
    </div>
    <div class="import-row">
      <input
        class="lx-input"
        type="url"
        placeholder="音源脚本地址（http/https）"
        :value="source.onlineUrl"
        :disabled="source.importing"
        @input="actions.setOnlineUrl($event.target.value)"
        @keyup.enter="actions.importSource"
      />
      <button class="lx-btn" type="button" :disabled="source.importing || !source.onlineUrl.trim()" @click="actions.importSource">{{ source.importing ? '导入中…' : '在线导入' }}</button>
    </div>
    <p class="hint">音源脚本用于解析部分歌曲播放地址，兼容洛雪音乐（LX Music）自定义源脚本格式；脚本由第三方提供，使用前请确认可信。</p>
    <div class="source-tools">
      <button class="lx-text-btn" type="button" :disabled="source.checkingUpdates" @click="actions.check">{{ source.checkingUpdates ? '检查中…' : '检查更新' }}</button>
    </div>
    <p v-if="source.result" class="source-result">{{ source.result }}</p>
  </dd>
</template>
