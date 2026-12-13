package com.anymusic.desktop

import android.content.pm.PackageManager
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

class MainActivity : TauriActivity() {
  // 由 Tauri 在创建 WebView 时回调，用来把返回键交给页面先处理
  private var pageView: WebView? = null

  override fun onWebViewCreate(webView: WebView) {
    pageView = webView
    // 页面通过 window.AndroidPlayback 告知播放状态与歌曲信息
    webView.addJavascriptInterface(PlaybackBridge(this), "AndroidPlayback")
    // 通知栏/锁屏控件和耳机媒体键最终都转成页面命令，交给播放器处理
    PlaybackSession.init(this) { action ->
      pageView?.evaluateJavascript(
        "(function(){try{return window.__androidMediaCommand ? !!window.__androidMediaCommand('$action') : false}catch(e){return false}})()",
        null,
      )
    }
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    // 应用始终是深色界面，系统栏统一用浅色图标，避免浅色模式下黑字看不见
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
      navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
    )
    super.onCreate(savedInstanceState)
    // 全屏布局下把内容让开状态栏 / 导航栏 / 刘海与输入法，否则顶栏会被状态栏压住
    val root = findViewById<ViewGroup>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars()
          or WindowInsetsCompat.Type.displayCutout()
          or WindowInsetsCompat.Type.ime()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      insets
    }

    // 返回键：先问页面是否消费（关弹窗 / 歌词 / 队列 / 回首页），
    // 页面返回 false 时才退出应用，否则从设置页按返回会直接关掉 App
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val view = pageView
        if (view == null) {
          finish()
          return
        }
        view.evaluateJavascript(
          "(function(){try{return window.__androidBack ? !!window.__androidBack() : false}catch(e){return false}})()"
        ) { handled ->
          if (handled != "true") finish()
        }
      }
    })
  }

  // 播放状态变化：播放时启动前台服务，暂停时停止。
  // 音频焦点交给 WebView 自己管理：开始出声时 Chromium 的 AudioFocusDelegate 会申请焦点，
  // 被其他应用抢占时它收到 AUDIOFOCUS_LOSS 并自动暂停媒体（页面会随之把状态改成暂停）。
  // 应用层不要再申请一次 —— 两个客户端会互相顶掉，实测表现为刚开始播放就"失焦"并立即暂停。
  fun onPlaybackStateChanged(playing: Boolean) {
    runOnUiThread {
      if (playing) {
        ensureNotificationPermission()
        PlaybackService.start(this)
      } else {
        PlaybackService.stop(this)
      }
    }
  }

  override fun onDestroy() {
    PlaybackService.stop(this)
    PlaybackSession.release()
    super.onDestroy()
  }

  private fun ensureNotificationPermission() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
      checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    ) {
      requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 1001)
    }
  }
}
