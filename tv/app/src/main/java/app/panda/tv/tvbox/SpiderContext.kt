package app.panda.tv.tvbox

import android.app.Application
import android.content.Context
import java.io.File

/** Provides the Application expected by CatVod plugins with files and preferences scoped to the approved JAR. */
internal class SpiderContext(base: Context, private val id: String) : Application() {
    private val root = File(base.filesDir, "tvbox-plugin-data/$id")

    init {
        attachBaseContext(base)
    }

    override fun getApplicationContext(): Context = this
    override fun getFilesDir(): File = File(root, "files").apply { mkdirs() }
    override fun getCacheDir(): File = File(root, "cache").apply { mkdirs() }
    override fun getExternalFilesDir(type: String?): File =
        File(root, "external").let { if (type == null) it else File(it, type) }.apply { mkdirs() }
    override fun getExternalFilesDirs(type: String?): Array<File> = arrayOf(getExternalFilesDir(type))
    override fun getSharedPreferences(name: String, mode: Int) = super.getSharedPreferences("panda-spider-$id.$name", MODE_PRIVATE)

    fun clearCloud() {
        if (root.isDirectory) syncCloud(emptyMap())
    }

    fun syncCloud(accounts: Map<CloudDriveProvider, CloudDriveAccount>) {
        for (directory in listOf(filesDir, cacheDir, getExternalFilesDir(null))) SpiderCloudFiles.sync(directory, accounts)
        val edit = getSharedPreferences("${packageName}_preferences", MODE_PRIVATE).edit()
        for ((provider, plainKey, encryptedKey) in legacyKeys) {
            val credential = accounts[provider]?.credential
            edit.remove(encryptedKey)
            if (credential == null) edit.remove(plainKey).remove(provider.id)
            else edit.putString(plainKey, credential).putString(provider.id, credential)
        }
        check(edit.commit()) { "无法保存插件凭证" }
    }

    companion object {
        private val legacyKeys = listOf(
            Triple(CloudDriveProvider.QUARK, ".quark", "mi.quark"),
            Triple(CloudDriveProvider.UC, ".uc", "mi.uc"),
            Triple(CloudDriveProvider.BAIDU, ".baidu", "mi.baidu"),
            Triple(CloudDriveProvider.ALIPAN, ".aliyun", "mi.aliyun"),
        )

        fun clearLegacyPreferences(context: Context) {
            val markers = context.getSharedPreferences("panda_cloud_sync_markers", MODE_PRIVATE)
            val legacy = context.getSharedPreferences("${context.packageName}_preferences", MODE_PRIVATE)
            val edit = legacy.edit()
            for ((provider, plainKey, encryptedKey) in legacyKeys) {
                if (!markers.getString(provider.id, null).isNullOrEmpty()) {
                    edit.remove(plainKey).remove(encryptedKey).remove(provider.id)
                }
            }
            if (edit.commit()) markers.edit().clear().commit()
        }
    }
}
