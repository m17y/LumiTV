package app.panda.tv.tvbox

import app.panda.tv.model.Json
import app.panda.tv.storage.writeAtomic
import java.io.File
import java.io.IOException

internal object SpiderCloudFiles {
    fun clearLegacy(dir: File, accounts: Map<CloudDriveProvider, CloudDriveAccount>) {
        val tvDir = File(dir, "TV")
        for ((provider, account) in accounts) {
            for (target in targets(dir, tvDir, provider)) {
                runCatching {
                    if (target.isFile && target.length() <= 65_536 && target.readText() == account.credential) target.delete()
                }
            }
        }
        runCatching {
            val combined = File(tvDir, "cloud_drives.json")
            if (combined.isFile && combined.length() <= 256 * 1024) {
                val fields = Json.parseObject(combined.readText())
                if (keys.all { (provider, key) ->
                        val value = fields[key]
                        value is String && (value.isEmpty() || value == accounts[provider]?.credential)
                    }) combined.delete()
            }
        }
    }

    fun sync(dir: File, accounts: Map<CloudDriveProvider, CloudDriveAccount>) {
        val tvDir = File(dir, "TV")
        for (provider in CloudDriveProvider.values()) {
            val credential = accounts[provider]?.credential
            for (target in targets(dir, tvDir, provider)) {
                if (credential != null) writeAtomic(target, credential.toByteArray(Charsets.UTF_8))
                else if (target.exists() && !target.delete()) throw IOException("无法清理插件凭证文件")
            }
        }
        val combined = File(tvDir, "cloud_drives.json")
        if (accounts.isNotEmpty()) {
            val fields = keys.entries.associate { (provider, key) -> key to accounts[provider]?.credential.orEmpty() }
            writeAtomic(combined, Json.stringify(fields).toByteArray(Charsets.UTF_8))
        } else if (combined.exists() && !combined.delete()) {
            throw IOException("无法清理插件凭证文件")
        }
    }

    private fun targets(dir: File, tvDir: File, provider: CloudDriveProvider): List<File> =
        provider.spiderFileNames.flatMap { listOf(File(dir, it), File(tvDir, it)) }

    private val keys = mapOf(
        CloudDriveProvider.QUARK to "quark_cookie",
        CloudDriveProvider.UC to "uc_cookie",
        CloudDriveProvider.ALIPAN to "ali_token",
        CloudDriveProvider.PAN115 to "115_cookie",
        CloudDriveProvider.BAIDU to "baidu_cookie",
        CloudDriveProvider.TIANYI to "tianyi_cookie",
        CloudDriveProvider.PAN123 to "123_cookie",
        CloudDriveProvider.PIKPAK to "pikpak",
        CloudDriveProvider.MOBILE to "yd_cookie",
    )
}
