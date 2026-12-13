package com.anymusic.desktop

import android.webkit.JavascriptInterface

/**
 * 页面通过 window.AndroidPlayback 把播放状态和歌曲信息告诉原生端。
 * 音源脚本跑在 Web Worker 里，拿不到这个对象，不会误触发。
 */
class PlaybackBridge(private val activity: MainActivity) {
  @JavascriptInterface
  fun setPlaying(playing: Boolean, positionMs: Long) {
    PlaybackSession.setPlaying(playing, positionMs)
    activity.onPlaybackStateChanged(playing)
    PlaybackService.refresh()
  }

  @JavascriptInterface
  fun setMetadata(title: String, artist: String, album: String, durationMs: Long) {
    PlaybackSession.setMetadata(title, artist, album, durationMs)
    PlaybackService.refresh()
  }
}
