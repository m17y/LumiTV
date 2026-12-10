package app.panda.tv.tvbox

import app.panda.tv.model.Json
import okhttp3.FormBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okio.ByteString.Companion.decodeBase64
import java.net.URLEncoder
import java.util.UUID
import java.util.concurrent.TimeUnit

data class QrLoginSession(
    val provider: CloudDriveProvider,
    val qrContent: String,
    val token: String,
    val aux: Map<String, String> = emptyMap(),
)

sealed class QrPollResult {
    data object Waiting : QrPollResult()
    data object Scanned : QrPollResult()
    data object Expired : QrPollResult()
    data class Confirmed(val credential: String, val userName: String) : QrPollResult()
    data class Failed(val message: String) : QrPollResult()
}

/**
 * Native TV QR code login and credential verification for major Chinese cloud drives
 * (Quark, UC, Alipan / AliyunDrive, 115).
 */
class CloudDriveAuth(
    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(12, TimeUnit.SECONDS)
        .readTimeout(15, TimeUnit.SECONDS)
        .followRedirects(true)
        .build(),
) {
    private val ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

    fun startQrLogin(provider: CloudDriveProvider): QrLoginSession = when (provider) {
        CloudDriveProvider.QUARK -> startQuarkQr()
        CloudDriveProvider.UC -> startUcQr()
        CloudDriveProvider.ALIPAN -> startAlipanQr()
        CloudDriveProvider.PAN115 -> start115Qr()
        else -> throw UnsupportedOperationException("${provider.displayName}请使用手机同WiFi扫码推送凭证")
    }

    fun pollQrLogin(session: QrLoginSession): QrPollResult = when (session.provider) {
        CloudDriveProvider.QUARK -> pollQuarkQr(session)
        CloudDriveProvider.UC -> pollUcQr(session)
        CloudDriveProvider.ALIPAN -> pollAlipanQr(session)
        CloudDriveProvider.PAN115 -> poll115Qr(session)
        else -> QrPollResult.Failed("不支持此网盘的二维码登录")
    }

    fun verifyCredential(provider: CloudDriveProvider, credential: String): String {
        val clean = credential.trim()
        if (clean.isEmpty()) return ""
        return try {
            when (provider) {
                CloudDriveProvider.QUARK -> {
                    val req = Request.Builder()
                        .url("https://pan.quark.cn/account/info?fr=pc&platform=pc")
                        .header("User-Agent", ua)
                        .header("Cookie", clean)
                        .header("Referer", "https://pan.quark.cn/")
                        .build()
                    client.newCall(req).execute().use { resp ->
                        val root = Json.parseObject(resp.body?.string().orEmpty())
                        Json.text(Json.row(root["data"])["nickname"]).orEmpty()
                    }
                }
                CloudDriveProvider.UC -> {
                    val req = Request.Builder()
                        .url("https://drive.uc.cn/account/info?fr=pc&platform=pc")
                        .header("User-Agent", ua)
                        .header("Cookie", clean)
                        .header("Referer", "https://drive.uc.cn/")
                        .build()
                    client.newCall(req).execute().use { resp ->
                        val root = Json.parseObject(resp.body?.string().orEmpty())
                        Json.text(Json.row(root["data"])["nickname"]).orEmpty()
                    }
                }
                else -> ""
            }
        } catch (_: Exception) {
            ""
        }
    }

    private fun startQuarkQr(): QrLoginSession {
        val reqId = UUID.randomUUID().toString()
        val url = "https://uop.quark.cn/cas/ajax/getTokenForQrcodeLogin?client_id=532&v=1.2&request_id=$reqId"
        val body = getJson(url, referer = "https://pan.quark.cn/")
        val token = parseCasToken(body) ?: throw IllegalStateException("获取夸克登录二维码失败")
        val qr = "https://su.quark.cn/4_eMHBJ?token=${enc(token)}&client_id=532&ssb=weblogin&uc_param_str=&uc_biz_str=S%3Acustom%7COPT%3ASAREA%400%7COPT%3AIMMERSIVE%401%7COPT%3ABACK_BTN_STYLE%400"
        return QrLoginSession(CloudDriveProvider.QUARK, qr, token, mapOf("requestId" to reqId))
    }

    private fun pollQuarkQr(session: QrLoginSession): QrPollResult {
        val reqId = session.aux["requestId"] ?: UUID.randomUUID().toString()
        val url = "https://uop.quark.cn/cas/ajax/getServiceTicketByQrcodeToken?client_id=532&v=1.2&token=${enc(session.token)}&request_id=$reqId"
        val body = getJson(url, referer = "https://pan.quark.cn/")
        val status = (body["status"] as? Number)?.toInt() ?: -1
        return when (status) {
            2000000 -> {
                val st = Json.text(Json.row(Json.row(body["data"])["members"])["service_ticket"]).orEmpty()
                if (st.isEmpty()) return QrPollResult.Failed("未获取到夸克登录票据")
                exchangeCasTicket("https://pan.quark.cn/account/info?st=${enc(st)}&lw=scan", "https://pan.quark.cn/")
            }
            50004001 -> QrPollResult.Waiting
            50004002 -> QrPollResult.Expired
            50004003 -> QrPollResult.Scanned
            else -> QrPollResult.Waiting
        }
    }

    private fun startUcQr(): QrLoginSession {
        val reqId = UUID.randomUUID().toString()
        val url = "https://api.open.uc.cn/cas/ajax/getTokenForQrcodeLogin?client_id=381&v=1.2&request_id=$reqId"
        val body = getJson(url, referer = "https://drive.uc.cn/")
        val token = parseCasToken(body) ?: throw IllegalStateException("获取UC网盘登录二维码失败")
        val qr = "https://su.uc.cn/1_n0ZCv?uc_param_str=dsdnfrpfbivesscpgimibtbmnijblauputogpintnwktprchmt&token=${enc(token)}&client_id=381&uc_biz_str=S%3Acustom%7CC%3Atitlebar_fix"
        return QrLoginSession(CloudDriveProvider.UC, qr, token, mapOf("requestId" to reqId))
    }

    private fun pollUcQr(session: QrLoginSession): QrPollResult {
        val reqId = session.aux["requestId"] ?: UUID.randomUUID().toString()
        val url = "https://api.open.uc.cn/cas/ajax/getServiceTicketByQrcodeToken?client_id=381&v=1.2&token=${enc(session.token)}&request_id=$reqId"
        val body = getJson(url, referer = "https://drive.uc.cn/")
        val status = (body["status"] as? Number)?.toInt() ?: -1
        return when (status) {
            2000000 -> {
                val st = Json.text(Json.row(Json.row(body["data"])["members"])["service_ticket"]).orEmpty()
                if (st.isEmpty()) return QrPollResult.Failed("未获取到UC网盘登录票据")
                exchangeCasTicket("https://drive.uc.cn/account/info?st=${enc(st)}&lw=scan", "https://drive.uc.cn/")
            }
            50004001 -> QrPollResult.Waiting
            50004002 -> QrPollResult.Expired
            50004003 -> QrPollResult.Scanned
            else -> QrPollResult.Waiting
        }
    }

    private fun exchangeCasTicket(url: String, referer: String): QrPollResult {
        val req = Request.Builder().url(url).header("User-Agent", ua).header("Referer", referer).build()
        client.newCall(req).execute().use { resp ->
            val setCookies = resp.headers("Set-Cookie")
            val cookieMap = LinkedHashMap<String, String>()
            for (sc in setCookies) {
                val pair = sc.substringBefore(';').trim()
                val eq = pair.indexOf('=')
                if (eq > 0) cookieMap[pair.substring(0, eq).trim()] = pair.substring(eq + 1).trim()
            }
            val cookie = cookieMap.entries.joinToString("; ") { "${it.key}=${it.value}" }
            val text = resp.body?.string().orEmpty()
            val nickname = runCatching {
                val root = Json.parseObject(text)
                Json.text(Json.row(root["data"])["nickname"]).orEmpty()
            }.getOrDefault("")
            if (cookie.isBlank()) return QrPollResult.Failed("未返回登录 Cookie，请重试")
            return QrPollResult.Confirmed(cookie, nickname)
        }
    }

    private fun startAlipanQr(): QrLoginSession {
        val url = "https://passport.aliyundrive.com/newlogin/qrcode/generate.do?appName=aliyun_drive&fromSite=52&appEntrance=web&isMobile=false&lang=zh_CN&returnUrl=&bizParams=&_bx-v=2.2.3"
        val root = getJson(url, referer = "https://www.alipan.com/")
        val data = Json.row(Json.row(root["content"])["data"])
        val codeContent = Json.text(data["codeContent"]).orEmpty()
        val t = data["t"]?.toString().orEmpty()
        val ck = Json.text(data["ck"]).orEmpty()
        if (codeContent.isEmpty() || t.isEmpty() || ck.isEmpty()) {
            throw IllegalStateException("获取阿里云盘登录二维码失败")
        }
        return QrLoginSession(CloudDriveProvider.ALIPAN, codeContent, ck, mapOf("t" to t, "ck" to ck))
    }

    private fun pollAlipanQr(session: QrLoginSession): QrPollResult {
        val form = FormBody.Builder()
            .add("t", session.aux["t"].orEmpty())
            .add("ck", session.aux["ck"].orEmpty())
            .add("appName", "aliyun_drive")
            .add("appEntrance", "web")
            .add("isMobile", "false")
            .add("lang", "zh_CN")
            .add("returnUrl", "")
            .add("fromSite", "52")
            .add("bizParams", "")
            .add("navlanguage", "zh-CN")
            .add("navPlatform", "MacIntel")
            .build()
        val req = Request.Builder()
            .url("https://passport.aliyundrive.com/newlogin/qrcode/query.do?appName=aliyun_drive&fromSite=52&_bx-v=2.2.3")
            .header("User-Agent", ua)
            .header("Referer", "https://www.alipan.com/")
            .post(form)
            .build()
        val root = client.newCall(req).execute().use { resp ->
            Json.parseObject(resp.body?.string().orEmpty())
        }
        return parseAlipanPollResponse(root)
    }

    private fun start115Qr(): QrLoginSession {
        val root = getJson("https://qrcodeapi.115.com/api/1.0/web/1.0/token/", referer = "https://115.com/")
        val data = Json.row(root["data"])
        val uid = Json.text(data["uid"]).orEmpty()
        val time = data["time"]?.toString().orEmpty()
        val sign = Json.text(data["sign"]).orEmpty()
        val qrcode = Json.text(data["qrcode"]).orEmpty()
        if (uid.isEmpty() || qrcode.isEmpty()) throw IllegalStateException("获取115网盘登录二维码失败")
        return QrLoginSession(CloudDriveProvider.PAN115, qrcode, uid, mapOf("uid" to uid, "time" to time, "sign" to sign))
    }

    private fun poll115Qr(session: QrLoginSession): QrPollResult {
        val uid = session.aux["uid"].orEmpty()
        val time = session.aux["time"].orEmpty()
        val sign = session.aux["sign"].orEmpty()
        val url = "https://qrcodeapi.115.com/get/status/?uid=${enc(uid)}&time=${enc(time)}&sign=${enc(sign)}&_=${System.currentTimeMillis()}"
        val root = getJson(url, referer = "https://115.com/")
        val status = (Json.row(root["data"])["status"] as? Number)?.toInt() ?: 0
        return when (status) {
            1 -> QrPollResult.Scanned
            -2 -> QrPollResult.Expired
            2 -> {
                val form = FormBody.Builder().add("account", uid).add("app", "web").build()
                val req = Request.Builder()
                    .url("https://passportapi.115.com/app/1.0/web/1.0/login/qrcode/")
                    .header("User-Agent", ua)
                    .header("Referer", "https://115.com/")
                    .post(form)
                    .build()
                client.newCall(req).execute().use { resp ->
                    val loginRoot = Json.parseObject(resp.body?.string().orEmpty())
                    val data = Json.row(loginRoot["data"])
                    val cookieObj = Json.row(data["cookie"])
                    val parts = cookieObj.entries.mapNotNull { (k, v) ->
                        val s = v?.toString()?.trim().orEmpty()
                        if (s.isNotEmpty()) "$k=$s" else null
                    }
                    if (parts.isEmpty()) QrPollResult.Failed("115登录未返回 Cookie")
                    else QrPollResult.Confirmed(parts.joinToString("; "), Json.text(data["user_name"]).orEmpty())
                }
            }
            else -> QrPollResult.Waiting
        }
    }

    private fun getJson(url: String, referer: String): Map<String, Any?> {
        val req = Request.Builder().url(url).header("User-Agent", ua).header("Referer", referer).build()
        return client.newCall(req).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (text.isBlank()) emptyMap() else Json.parseObject(text)
        }
    }

    private fun enc(value: String): String = URLEncoder.encode(value, "UTF-8")

    companion object {
        fun parseCasToken(root: Map<String, Any?>): String? {
            return Json.text(Json.row(Json.row(root["data"])["members"])["token"])?.takeIf { it.isNotBlank() }
        }

        fun parseAlipanPollResponse(root: Map<String, Any?>): QrPollResult {
            val data = Json.row(Json.row(root["content"])["data"])
            return when (Json.text(data["qrCodeStatus"]).orEmpty()) {
                "NEW" -> QrPollResult.Waiting
                "SCANED" -> QrPollResult.Scanned
                "EXPIRED", "CANCELED" -> QrPollResult.Expired
                "CONFIRMED" -> {
                    val bizExtB64 = Json.text(data["bizExt"]).orEmpty()
                    val decoded = bizExtB64.decodeBase64()?.utf8().orEmpty()
                    if (decoded.isBlank()) return QrPollResult.Failed("阿里云盘登录数据解析失败")
                    val ext = Json.parseObject(decoded)
                    val pds = Json.row(ext["pds_login_result"])
                    val token = Json.text(pds["refreshToken"]).orEmpty()
                    val nick = Json.text(pds["nickName"]).orEmpty()
                    if (token.isEmpty()) QrPollResult.Failed("未获取到阿里云盘 Refresh Token")
                    else QrPollResult.Confirmed(token, nick)
                }
                else -> QrPollResult.Waiting
            }
        }
    }
}
