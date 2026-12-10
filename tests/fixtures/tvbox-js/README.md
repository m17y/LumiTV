# Native TVBox JavaScript fixture

This original ES module runs through the bundled QuickJS WASM host. Import it as
a type 3 TVBox site, using its immutable GitHub raw commit URL as `api` and the
same directory URL in `ext.host`. The native request bridge fetches this module,
`init.txt` and `search.html` at the network boundary.

It exercises async class initialization, synchronous HTTP, bundled Cheerio and
CryptoJS, UTF-8 Base64, opaque detail/player IDs and playback headers. Its search
metadata matches the existing 三体 (2023) detail used by the device harness. The
returned media is explicitly Big Buck Bunny, not 三体. This fixture is excluded
from installation packages and from the three public-configuration playback
results in the compatibility report.
