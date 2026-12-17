package com.anymusic.desktop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.os.Build
import android.os.IBinder

/**
 * 播放期间的前台服务：把进程提到前台，避免切后台或锁屏后被系统冻结/回收。
 * 通知同时承载媒体会话控件（上一首 / 播放暂停 / 下一首），音频仍由 WebView 里的 <audio> 播放。
 */
class PlaybackService : Service() {
  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val mediaAction = intent?.getStringExtra(EXTRA_MEDIA_ACTION)
    if (mediaAction != null) {
      PlaybackSession.send(mediaAction)
      return START_NOT_STICKY
    }
    instance = this
    createChannel()
    startForegroundCompat()
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onDestroy() {
    if (instance === this) instance = null
    super.onDestroy()
  }

  private fun startForegroundCompat() {
    val notification = buildNotification()
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = getSystemService(NotificationManager::class.java) ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "播放", NotificationManager.IMPORTANCE_LOW).apply {
        setShowBadge(false)
        description = "播放时保持后台运行"
      },
    )
  }

  private fun actionIntent(action: String, requestCode: Int): PendingIntent =
    PendingIntent.getService(
      this,
      requestCode,
      Intent(this, PlaybackService::class.java).putExtra(EXTRA_MEDIA_ACTION, action),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private fun mediaAction(icon: Int, label: String, action: String, requestCode: Int): Notification.Action =
    Notification.Action.Builder(
      Icon.createWithResource(this, icon),
      label,
      actionIntent(action, requestCode),
    ).build()

  private fun buildNotification(): Notification {
    val open = PendingIntent.getActivity(
      this,
      0,
      Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }
    val style = Notification.MediaStyle()
      .setMediaSession(PlaybackSession.token)
      .setShowActionsInCompactView(1)
    val playing = PlaybackSession.isPlaying
    return builder
      .setContentTitle(PlaybackSession.currentTitle)
      .setContentText(PlaybackSession.currentArtist)
      .setSubText("Some Music")
      .setSmallIcon(android.R.drawable.ic_media_play)
      .setContentIntent(open)
      .setCategory(Notification.CATEGORY_TRANSPORT)
      .setOngoing(true)
      .setStyle(style)
      .addAction(mediaAction(android.R.drawable.ic_media_previous, "上一首", "prev", 1))
      .addAction(
        mediaAction(
          if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
          if (playing) "暂停" else "播放",
          "play-pause",
          2,
        ),
      )
      .addAction(mediaAction(android.R.drawable.ic_media_next, "下一首", "next", 3))
      .build()
  }

  companion object {
    private const val CHANNEL_ID = "playback"
    private const val NOTIFICATION_ID = 1001
    private const val EXTRA_MEDIA_ACTION = "media_action"
    private var instance: PlaybackService? = null

    fun start(context: Context) {
      val intent = Intent(context, PlaybackService::class.java)
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      } catch (_: Exception) {
        // 后台启动前台服务在 Android 12+ 会被拒绝；此时放弃保活，播放本身不受影响
      }
    }

    fun stop(context: Context) {
      instance = null
      context.stopService(Intent(context, PlaybackService::class.java))
    }

    /** 切歌或元数据变化时刷新通知，避免锁屏控件停留在上一首 */
    fun refresh() {
      instance?.let { service ->
        try {
          val manager = service.getSystemService(NotificationManager::class.java)
          manager?.notify(NOTIFICATION_ID, service.buildNotification())
        } catch (_: Exception) {
          // 前台服务正在重启时忽略，下一次 startForeground 会重建通知
        }
      }
    }
  }
}
