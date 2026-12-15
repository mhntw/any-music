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
  <dt>第三方音源</dt>
  <dd>
    <div v-for="api in source.list" :key="api.id" class="api-row" :class="{ active: api.id === source.activeId }">
      <div v-if="source.editingId === api.id" class="api-edit">
        <input
          class="lx-input"
          type="url"
          placeholder="新的音源脚本地址（http/https）"
          :value="source.editingUrl"
          :disabled="source.savingUrl"
          @input="actions.setEditingUrl($event.target.value)"
          @keyup.enter="actions.saveSourceUrl(api.id)"
        />
        <button class="lx-btn" type="button" :disabled="source.savingUrl || !source.editingUrl.trim()" @click="actions.saveSourceUrl(api.id)">{{ source.savingUrl ? '保存中…' : '保存' }}</button>
        <button class="lx-text-btn" type="button" :disabled="source.savingUrl" @click="actions.cancelEdit">取消</button>
      </div>
      <template v-else>
        <div class="api-info">
          <span class="lx-check-label">
            {{ api.name }}
            <span v-if="api.version" class="lx-check-desc">{{ /^\d/.test(api.version) ? `v${api.version}` : api.version }}</span>
            <span v-if="api.codeHash" class="lx-check-desc">{{ api.codeHash.slice(0, 8) }}</span>
            <span
              class="lx-check-status"
              :class="{ off: api.id !== source.activeId }"
            >[{{ api.id === source.activeId ? source.statusLabel || '加载中' : '未启用' }}]</span>
            <span v-if="api.connect?.length" class="lx-check-desc">域名：{{ api.connect.join('、') }}</span>
            <span v-else class="lx-check-desc">域名：未声明</span>
            <button
              v-if="sourceUpdateOf(api.id)"
              class="source-update-badge"
              type="button"
              :disabled="source.updatingId === api.id"
              @click.stop.prevent="actions.applyUpdate(api.id)"
            >{{ source.updatingId === api.id ? '更新中…' : '可更新' }}</button>
          </span>
        </div>
        <button
          class="api-toggle"
          type="button"
          :disabled="source.checkingUpdates"
          @click.stop="actions.checkOne(api.id)"
        >{{ source.checkingId === api.id ? '检查中…' : '检查更新' }}</button>
        <button
          class="api-toggle"
          type="button"
          @click.stop="actions.startEdit(api.id)"
        >修改</button>
        <button
          class="api-toggle"
          type="button"
          @click.stop="actions.toggle(api.id)"
        >{{ api.id === source.activeId ? '停用' : '启用' }}</button>
        <button
          class="api-remove"
          :class="{ confirming: source.pendingRemoveId === api.id }"
          type="button"
          aria-label="删除音源"
          @click.stop="actions.remove(api.id)"
        >
          <span v-if="source.pendingRemoveId === api.id">确认删除</span>
          <span v-else>删除</span>
        </button>
      </template>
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
    <p v-if="source.result" class="source-result">{{ source.result }}</p>
  </dd>
</template>
