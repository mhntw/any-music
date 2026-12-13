package com.anymusic.desktop

import android.content.Context
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Handler
import android.os.Looper

/**
 * 通知栏/锁屏媒体控件与页面之间的通道。
 * 音频仍由 WebView 里的 <audio> 播放，这里只发布状态和把控件点击转成页面命令；
 * 音频焦点继续交给 WebView 自己管理，避免两个客户端互相顶掉。
 */
object PlaybackSession {
  private const val SESSION_TAG = "AnyMusic"

  private var session: MediaSession? = null
  private var command: ((String) -> Unit)? = null
  private var playing = false
  private var positionMs = 0L
  private var durationMs = 0L
  private var title = "Any Music"
  private var artist = ""
  private var album = ""

  val token: MediaSession.Token?
    get() = session?.sessionToken

  val currentTitle: String
    get() = title

  val currentArtist: String
    get() = artist

  val isPlaying: Boolean
    get() = playing

  fun init(context: Context, onCommand: (String) -> Unit) {
    command = onCommand
    if (session != null) return
    session = MediaSession(context.applicationContext, SESSION_TAG).apply {
      setCallback(object : MediaSession.Callback() {
        override fun onPlay() = send("play")
        override fun onPause() = send("pause")
        override fun onSkipToNext() = send("next")
        override fun onSkipToPrevious() = send("prev")
      })
      setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
      isActive = true
    }
    publishMetadata()
    publishState()
  }

  fun setPlaying(playing: Boolean, positionMs: Long) {
    this.playing = playing
    this.positionMs = positionMs.coerceAtLeast(0)
    publishState()
  }

  fun setMetadata(title: String, artist: String, album: String, durationMs: Long) {
    this.title = title.ifEmpty { "Any Music" }
    this.artist = artist
    this.album = album
    this.durationMs = durationMs.coerceAtLeast(0)
    publishMetadata()
    publishState()
  }

  /** 控件点击来自 binder 线程，统一切回主线程再执行页面脚本 */
  fun send(action: String) {
    Handler(Looper.getMainLooper()).post { command?.invoke(action) }
  }

  private fun publishMetadata() {
    session?.setMetadata(
      MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
        .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
        .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs)
        .build(),
    )
  }

  private fun publishState() {
    val actions =
      PlaybackState.ACTION_PLAY or
        PlaybackState.ACTION_PAUSE or
        PlaybackState.ACTION_PLAY_PAUSE or
        PlaybackState.ACTION_SKIP_TO_NEXT or
        PlaybackState.ACTION_SKIP_TO_PREVIOUS
    session?.setPlaybackState(
      PlaybackState.Builder()
        .setState(
          if (playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
          positionMs,
          1f,
        )
        .setActions(actions)
        .build(),
    )
  }

  fun release() {
    session?.isActive = false
    session?.release()
    session = null
    command = null
  }
}
