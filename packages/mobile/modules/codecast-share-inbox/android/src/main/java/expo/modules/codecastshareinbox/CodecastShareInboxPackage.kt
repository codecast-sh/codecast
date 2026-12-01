package expo.modules.codecastshareinbox

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.core.app.OnNewIntentProvider
import androidx.core.util.Consumer
import java.lang.ref.WeakReference
import expo.modules.core.interfaces.Package
import expo.modules.core.interfaces.ReactActivityLifecycleListener

// Collects images shared to Codecast for CodecastShareInboxModule.takeAll.
// Activity callbacks reach this listener synchronously, before React exists,
// unlike a module's OnNewIntent, which is dropped while the React context is
// still starting (a share into a task whose process Android killed).
class CodecastShareInboxPackage : Package {
  override fun createReactActivityLifecycleListeners(activityContext: Context?): List<ReactActivityLifecycleListener> =
    listOf(ShareIntentListener)
}

object ShareIntentListener : ReactActivityLifecycleListener {
  val waiting = mutableListOf<Uri>()

  override fun onCreate(activity: Activity?, savedInstanceState: Bundle?) {
    activity ?: return
    // Expo's delegate drops onNewIntent until the app has loaded (a share
    // into a task whose process was killed); ReactActivity then hands it to
    // androidx's listeners, so listen there too.
    (activity as? OnNewIntentProvider)?.addOnNewIntentListener(Consumer { onNewIntent(it) })
    // A restored activity (process killed, reopened from Recents) gets its
    // original launch intent again, and MainActivity drops the saved state
    // (super.onCreate(null)), so a restore is told apart by the task: the
    // same task with the same share was already taken.
    val uris = sharedImages(activity.intent ?: return)
    if (uris.isEmpty()) return
    val key = "${activity.taskId}:${uris.joinToString(",")}"
    val prefs = activity.getSharedPreferences("codecast-share-inbox", Context.MODE_PRIVATE)
    if (prefs.getString("launch", null) == key) return
    prefs.edit().putString("launch", key).apply()
    synchronized(waiting) { waiting += uris }
  }

  private var lastIntent = WeakReference<Intent>(null)

  override fun onNewIntent(intent: Intent?): Boolean {
    intent ?: return false
    synchronized(waiting) {
      // The same delivery can reach both paths; take it once.
      if (lastIntent.get() === intent) return false
      lastIntent = WeakReference(intent)
      waiting += sharedImages(intent)
    }
    return false
  }

  private fun sharedImages(intent: Intent): List<Uri> {
    if (intent.type?.startsWith("image/") != true) return emptyList()
    @Suppress("DEPRECATION")
    return when (intent.action) {
      Intent.ACTION_SEND -> listOfNotNull(intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM))
      Intent.ACTION_SEND_MULTIPLE -> intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
      else -> emptyList()
    }
  }
}
