package com.github.catvod;

/** CatVod host entry point used by current Spider.proxyUrl implementations. */
public final class Proxy {
    private static volatile int port = 9978;

    private Proxy() {}

    public static void setPort(int value) {
        if (value > 0 && value <= 65535) port = value;
    }

    public static String getUrl() { return getUrl(true); }

    public static String getUrl(boolean local) {
        return "http://127.0.0.1:" + port + "/proxy";
    }
}
