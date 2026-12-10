package com.github.catvod.parser;

import java.util.HashMap;
import java.util.LinkedHashMap;

/** Matches the legacy CatVod Mix parser entry point without contacting a parser service. */
public final class MixPandaFixture {
  public static String parse(LinkedHashMap<String, HashMap<String, String>> endpoints,
      String name, String flag, String page) {
    HashMap<String, String> endpoint = endpoints.get("fixture");
    if (endpoint == null || !"1".equals(endpoint.get("type")) ||
        !endpoint.get("ext").contains("from-fixture") || !"Mix fixture".equals(name) ||
        !"qq".equals(flag) || !"https://page.fixture.example.org/watch".equals(page)) {
      throw new IllegalArgumentException("Mix parser arguments were not preserved");
    }
    return "{\"url\":\"https://storage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4\","
      + "\"type\":\"mp4\",\"parse\":0,\"header\":{\"X-Fixture-Parser\":\"mix\"}}";
  }
}
