// The Android side of the share inbox (the iOS side is ios/, with the share
// extension in targets/share).
//
// app.json puts Codecast in the share sheet for images: the share arrives at
// MainActivity as a SEND or SEND_MULTIPLE intent, which ShareIntentListener
// (CodecastShareInboxPackage.kt) collects. takeAll copies each shared image
// into the app's cache, since the content:// grant lasts only as long as the
// activity, and hands each one over once.

package expo.modules.codecastshareinbox

import android.content.ContentResolver
import android.net.Uri
import android.webkit.MimeTypeMap
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

class CodecastShareInboxModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("CodecastShareInbox")

    Function("takeAll") {
      val uris = synchronized(ShareIntentListener.waiting) {
        ShareIntentListener.waiting.toList().also { ShareIntentListener.waiting.clear() }
      }
      val batch = System.currentTimeMillis()
      uris.mapIndexedNotNull { index, uri -> copyToCache(uri, batch, index) }
    }
  }

  private fun copyToCache(uri: Uri, batch: Long, index: Int): String? {
    val context = appContext.reactContext ?: return null
    // Only what another app hands over: a file path or our own provider would name this app's private files.
    if (uri.scheme != ContentResolver.SCHEME_CONTENT || uri.authority?.startsWith(context.packageName) == true) return null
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
