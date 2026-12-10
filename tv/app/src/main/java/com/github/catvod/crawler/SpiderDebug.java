package com.github.catvod.crawler;

import android.util.Log;

/**
 * Standard CatVod / TVBox Spider logging bridge invoked by external DEX spider jars.
 */
public final class SpiderDebug {
    private static final String TAG = "PandaTvSpider";

    private SpiderDebug() {
    }

    public static void log(String msg) {
        if (msg != null) Log.d(TAG, msg);
    }

    public static void log(Throwable e) {
        if (e != null) Log.w(TAG, e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName(), e);
    }
}
