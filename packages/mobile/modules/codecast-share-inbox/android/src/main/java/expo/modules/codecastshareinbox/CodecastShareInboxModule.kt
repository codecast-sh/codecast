// The Android side of the share inbox (the iOS side is ios/, with the share
// extension in targets/share).
//
// app.json puts Codecast in the share sheet for images: the share arrives at
// MainActivity as a SEND or SEND_MULTIPLE intent, as the launch intent on a
// cold start or through onNewIntent while the app runs. takeAll copies each
// shared image into the app's cache, since the content:// grant lasts only
// as long as the activity, and hands each one over once.

package expo.modules.codecastshareinbox

import android.content.Intent
import android.net.Uri
import android.webkit.MimeTypeMap
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

class CodecastShareInboxModule : Module() {
  private val waiting = mutableListOf<Uri>()
  private var launchIntentRead = false

  override fun definition() = ModuleDefinition {
    Name("CodecastShareInbox")

    OnNewIntent { intent ->
      synchronized(waiting) { waiting += sharedImages(intent) }
    }

    Function("takeAll") {
      val uris = synchronized(waiting) {
        if (!launchIntentRead) {
          launchIntentRead = true
          appContext.currentActivity?.intent?.let { waiting.addAll(0, sharedImages(it)) }
        }
        waiting.toList().also { waiting.clear() }
      }
      val batch = System.currentTimeMillis()
      uris.mapIndexedNotNull { index, uri -> copyToCache(uri, batch, index) }
    }
  }

  private fun sharedImages(intent: Intent): List<Uri> {
    // A task reopened from Recents gets its launch intent again; that share
    // was already taken.
    if (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return emptyList()
    if (intent.type?.startsWith("image/") != true) return emptyList()
    @Suppress("DEPRECATION")
    return when (intent.action) {
      Intent.ACTION_SEND -> listOfNotNull(intent.getParcelableExtra(Intent.EXTRA_STREAM))
      Intent.ACTION_SEND_MULTIPLE -> intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
      else -> emptyList()
    }
  }

  private fun copyToCache(uri: Uri, batch: Long, index: Int): String? {
    val context = appContext.reactContext ?: return null
    val resolver = context.contentResolver
    val ext = resolver.getType(uri)?.let { MimeTypeMap.getSingleton().getExtensionFromMimeType(it) } ?: "jpg"
    val dir = File(context.cacheDir, "share-inbox").apply { mkdirs() }
    val file = File(dir, "$batch-$index.$ext")
    return try {
      resolver.openInputStream(uri)?.use { input -> file.outputStream().use { input.copyTo(it) } } ?: return null
      Uri.fromFile(file).toString()
    } catch (e: Exception) {
      file.delete()
      null
    }
  }
}
