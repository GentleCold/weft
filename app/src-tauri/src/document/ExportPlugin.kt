package app.weft.client

import android.app.Activity
import android.content.Intent
import android.os.ParcelFileDescriptor
import android.webkit.MimeTypeMap
import androidx.activity.result.ActivityResult
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.annotation.InvokeArg
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File
import java.io.IOException
import kotlin.concurrent.thread

@InvokeArg
internal class ExportArgs {
    lateinit var folder: String
    lateinit var writing: Channel
}

// The renderer cannot supply a source path or destination URI. Rust keeps
// one file in a random private folder until the picker and copy finish.
@TauriPlugin
class ExportPlugin(private val activity: Activity) : Plugin(activity) {
    private fun source(folder: String): File {
        require(folder.matches(Regex("[A-Za-z0-9]{20}")))
        val root = File(activity.cacheDir, "weft-exports").canonicalFile
        val dir = File(root, folder)
        val file = dir.listFiles()?.singleOrNull() ?: throw IOException()
        require(file.isFile && file.canonicalFile.parentFile == dir)
        return file
    }

    @Command
    fun save(invoke: Invoke) {
        try {
            val file = source(invoke.parseArgs(ExportArgs::class.java).folder)
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(file.extension.lowercase())
                    ?: "application/octet-stream"
                putExtra(Intent.EXTRA_TITLE, file.name)
            }
            startActivityForResult(invoke, intent, "saved")
        } catch (_: Exception) {
            invoke.reject("Cannot open the document picker")
        }
    }

    @ActivityCallback
    fun saved(invoke: Invoke, result: ActivityResult) {
        if (result.resultCode == Activity.RESULT_CANCELED) {
            invoke.resolveObject(false)
            return
        }
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null || uri.scheme != "content") {
            invoke.reject("No document selected")
            return
        }
        thread(name = "weft-export") {
            val resolver = activity.contentResolver
            try {
                val args = invoke.parseArgs(ExportArgs::class.java)
                val file = source(args.folder)
                runCatching { args.writing.sendObject(true) }
                file.inputStream().use { input ->
                    val expected = input.channel.size()
                    val descriptor = resolver.openFileDescriptor(uri, "wt") ?: throw IOException()
                    // A provider can watch for close or closeWithError. Keep
                    // its ParcelFileDescriptor intact, including for pipes.
                    ParcelFileDescriptor.AutoCloseOutputStream(descriptor).use { output ->
                        try {
                            check(input.copyTo(output, 128 * 1024) == expected)
                            output.flush()
                            if (descriptor.statSize >= 0) {
                                output.fd.sync()
                                check(descriptor.statSize == expected)
                            }
                            descriptor.checkError()
                        } catch (ex: Exception) {
                            runCatching { descriptor.closeWithError("Incomplete document") }
                            throw ex
                        }
                    }
                }
            } catch (_: Exception) {
                // Only the provider knows whether the URI was newly created.
                // Never delete a user-selected document after an I/O error.
                invoke.reject("Cannot write the document")
                return@thread
            }
            invoke.resolveObject(true)
        }
    }
}
