package com.github.catvod.crawler;

import android.content.Context;
import android.net.Uri;
import org.json.JSONObject;

import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.TimeUnit;

import okhttp3.Dns;
import okhttp3.OkHttpClient;

/**
 * Standard CatVod / TVBox Spider host superclass required by external type-3 DEX spider jars
 * (such as wex.json and facat.json).
 */
public abstract class Spider {
    public static JSONObject empty = new JSONObject();
    public String siteKey;
    protected static Context mContext;
    private static volatile Dns sSafeDns = Dns.SYSTEM;
    private static volatile OkHttpClient sClient;

    public static void setSafeDns(Dns dns) {
        sSafeDns = dns != null ? dns : Dns.SYSTEM;
    }

    public static Dns safeDns() {
        return sSafeDns;
    }

    public static OkHttpClient client() {
        OkHttpClient existing = sClient;
        if (existing != null) return existing;
        synchronized (Spider.class) {
            if (sClient == null) {
                sClient = new OkHttpClient.Builder()
                        .connectTimeout(15, TimeUnit.SECONDS)
                        .readTimeout(20, TimeUnit.SECONDS)
                        .writeTimeout(20, TimeUnit.SECONDS)
                        .dns(safeDns())
                        .build();
            }
            return sClient;
        }
    }

    public void init(Context context) throws Exception {
        mContext = context;
    }

    public void init(Context context, String extend) throws Exception {
        init(context);
    }

    public String homeContent(boolean filter) throws Exception {
        return "";
    }

    public String homeVideoContent() throws Exception {
        return "";
    }

    public String categoryContent(String tid, String pg, boolean filter, HashMap<String, String> extend) throws Exception {
        return "";
    }

    public String detailContent(List<String> ids) throws Exception {
        return "";
    }

    public String searchContent(String key, boolean quick) throws Exception {
        return "";
    }

    public String searchContent(String key, boolean quick, String pg) throws Exception {
        return searchContent(key, quick);
    }

    public String playerContent(String flag, String id, List<String> vipFlags) throws Exception {
        return "";
    }

    public String liveContent(String url) throws Exception {
        return "";
    }

    public boolean manualVideoCheck() throws Exception {
        return false;
    }

    public boolean isVideoFormat(String url) throws Exception {
        return false;
    }

    public Object[] proxyLocal(Map<String, String> params) throws Exception {
        return null;
    }

    public Object[] proxy(Map<String, String> params) throws Exception {
        return proxyLocal(params);
    }

    public String proxyUrl() {
        return proxyUrl(java.util.Collections.emptyMap());
    }

    public String proxyUrl(Map<String, String> params) {
        Uri.Builder url = Uri.parse(com.github.catvod.Proxy.getUrl(true)).buildUpon();
        url.appendQueryParameter("do", "jar");
        url.appendQueryParameter("siteKey", siteKey);
        for (Map.Entry<String, String> entry : params.entrySet()) url.appendQueryParameter(entry.getKey(), entry.getValue());
        return url.build().toString();
    }

    public void cancelByTag() {
    }

    public String action(String action) throws Exception {
        return "";
    }

    public void destroy() {
    }
}
