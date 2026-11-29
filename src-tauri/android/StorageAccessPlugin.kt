package app.vault.encrypted

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * The one thing Android will not let a webview do: open the "All files access"
 * page. That permission has no runtime dialog, so the user has to flip it in
 * Settings, and this is only a shortcut to that page.
 */
@TauriPlugin
class StorageAccessPlugin(private val host: android.app.Activity) : Plugin(host) {
  @Command
  fun openSettings(invoke: Invoke) {
    val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
    } else {
      Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
        data = Uri.fromParts("package", host.packageName, null)
      }
    }
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    host.startActivity(intent)

    val result = JSObject()
    result.put("opened", true)
    invoke.resolve(result)
  }

  /** Back on the start screen: nothing to navigate to, so close the app. */
  @Command
  fun closeApp(invoke: Invoke) {
    invoke.resolve()
    host.finish()
  }
}
