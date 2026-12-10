package com.github.catvod.parser;

import java.util.LinkedHashMap;

/** A deterministic network-boundary JAR fixture for the production Android runtime. */
public final class JsonPandaFixture {
  public static String parse(LinkedHashMap<String, String> endpoints, String page) {
    if (!"https://parser.fixture.example.org/?url=".equals(endpoints.get("fixture")) ||
        !"https://page.fixture.example.org/watch".equals(page)) {
      throw new IllegalArgumentException("Json parser arguments were not preserved");
    }
    return "{\"url\":\"https://storage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4\","
      + "\"type\":\"mp4\",\"parse\":0,\"header\":{\"X-Fixture-Parser\":\"json\"}}";
  }
}
