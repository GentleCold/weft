package app.weft.client

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin
import java.io.File

@TauriPlugin
class UpdatePlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun install(invoke: Invoke) {
        try {
            val manager = activity.packageManager
            val id = activity.packageName
            if (Build.VERSION.SDK_INT >= 26 && !manager.canRequestPackageInstalls()) {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$id")))
                invoke.resolveObject(false)
                return
            }
            val apk = File(activity.cacheDir, "weft-update/update.apk")
            val candidate = requireNotNull(manager.getPackageArchiveInfo(apk.path, 0))
            require(candidate.packageName == id && candidate.versionCode > manager.getPackageInfo(id, 0).versionCode)
            val uri = FileProvider.getUriForFile(activity, "$id.fileprovider", apk)
            activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            })
            invoke.resolveObject(true)
        } catch (_: Exception) {
            invoke.reject("Cannot start the Android package installer")
        }
    }
}
