# Native TVBox parser fixture

These original Java classes implement the CatVod Json (type 2) and Mix (type 3)
reflection signatures. They assert that parser names, endpoint maps, ext, flags and
page addresses survive the production Android host and plugin process. The JAR is
a test fixture fetched at the network boundary and explicitly approved by its SHA-256;
it is never included in a Panda installation package.

Build with JDK 21 and Android build-tools 37, replacing the tool paths for your machine:

```powershell
New-Item -ItemType Directory -Force .tmp/tvbox-parser-classes | Out-Null
javac --release 8 -d .tmp/tvbox-parser-classes tests/fixtures/tvbox-parsers/JsonPandaFixture.java tests/fixtures/tvbox-parsers/MixPandaFixture.java
d8 --min-api 22 --lib <android-sdk>/platforms/android-37.0/android.jar --output tests/fixtures/tvbox-parsers/parser-fixture.jar .tmp/tvbox-parser-classes/com/github/catvod/parser/JsonPandaFixture.class .tmp/tvbox-parser-classes/com/github/catvod/parser/MixPandaFixture.class
```

The returned public MP4 address is only a media value used by the fixture; native
parser validation does not download or play that file. Public TVBox playback is
validated separately using the three configurations in the compatibility report.
