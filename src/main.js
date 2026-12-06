import { createApp } from 'vue'
import App from './App.vue'
import './style.css'
import { migrateStorage } from './utils'

// 启动前统一升级本地数据结构，旧版本数据在这里迁移
migrateStorage()

const app = createApp(App)

// 未捕获异常兜底：写控制台，同时转发给界面做一次提示
function reportError(error, source) {
  console.error(`[${source}]`, error)
  const message = String(error?.message || error || '未知错误')
  window.dispatchEvent(new CustomEvent('app-error', { detail: message }))
}

app.config.errorHandler = (error, _instance, info) => reportError(error, `vue:${info}`)
window.addEventListener('unhandledrejection', event => reportError(event.reason, 'promise'))

app.mount('#app')
