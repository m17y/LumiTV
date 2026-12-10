package app.panda.tv.tvbox

import app.panda.tv.model.Json
import app.panda.tv.storage.writeAtomic
import java.io.File

/** Atomic private store for cloud drive credentials. */
class CloudDriveStore(private val file: File) {
    private val lock = Any()
    private val listeners = ArrayList<(Map<CloudDriveProvider, CloudDriveAccount>) -> Unit>()
    private val accounts = LinkedHashMap<CloudDriveProvider, CloudDriveAccount>()

    init {
        reload()
    }

    internal fun reload() = synchronized(lock) { accounts.clear(); loadInitial() }

    fun all(): Map<CloudDriveProvider, CloudDriveAccount> = synchronized(lock) { LinkedHashMap(accounts) }

    fun get(provider: CloudDriveProvider): CloudDriveAccount? = synchronized(lock) { accounts[provider] }

    fun subscribe(listener: (Map<CloudDriveProvider, CloudDriveAccount>) -> Unit): () -> Unit {
        synchronized(lock) { listeners.add(listener) }
        return { synchronized(lock) { listeners.remove(listener) } }
    }

    fun save(provider: CloudDriveProvider, credential: String, userName: String = ""): CloudDriveAccount {
        val clean = credential.trim()
        require(clean.isNotEmpty() && clean.length <= 16_384) { "网盘凭证无效" }
        val account = CloudDriveAccount(
            provider = provider,
            credential = clean,
            userName = userName.trim(),
            updatedAt = System.currentTimeMillis(),
        )
        val snapshot: Map<CloudDriveProvider, CloudDriveAccount>
        val targets: List<(Map<CloudDriveProvider, CloudDriveAccount>) -> Unit>
        synchronized(lock) {
            persistLocked(accounts + (provider to account))
            accounts[provider] = account
            snapshot = LinkedHashMap(accounts)
            targets = listeners.toList()
        }
        for (l in targets) l(snapshot)
        return account
    }

    fun remove(provider: CloudDriveProvider) {
        val snapshot: Map<CloudDriveProvider, CloudDriveAccount>
        val targets: List<(Map<CloudDriveProvider, CloudDriveAccount>) -> Unit>
        synchronized(lock) {
            persistLocked(accounts - provider)
            accounts.remove(provider)
            snapshot = LinkedHashMap(accounts)
            targets = listeners.toList()
        }
        for (l in targets) l(snapshot)
    }

    private fun loadInitial() {
        if (!file.exists()) return
        try {
            val root = Json.parseObject(file.readText(Charsets.UTF_8))
            val map = Json.row(root["accounts"])
            for ((key, raw) in map) {
                val provider = CloudDriveProvider.fromId(key) ?: continue
                val row = Json.row(raw)
                val cred = Json.text(row["credential"])?.trim().orEmpty()
                if (cred.isEmpty()) continue
                accounts[provider] = CloudDriveAccount(
                    provider = provider,
                    credential = cred,
                    userName = Json.text(row["userName"]).orEmpty(),
                    updatedAt = (row["updatedAt"] as? Number)?.toLong() ?: 0L,
                )
            }
        } catch (_: Exception) {
            accounts.clear()
        }
    }

    private fun persistLocked(next: Map<CloudDriveProvider, CloudDriveAccount>) {
        val encoded = linkedMapOf<String, Any?>()
        for ((provider, account) in next) {
            encoded[provider.id] = linkedMapOf(
                "credential" to account.credential,
                "userName" to account.userName,
                "updatedAt" to account.updatedAt,
            )
        }
        writeAtomic(file, Json.stringify(linkedMapOf("accounts" to encoded)).toByteArray(Charsets.UTF_8))
    }

}
