# Attribution

Rocket's social protocol, standalone add-on, Intercom transport and SQLite connection
code are derived from [Intercom Gator](https://github.com/Trac-Systems/intercom-gator),
revision `3df52d963f7594c542a643e4b9b730f97fd43cb2` on `fix/write-amplification`.
The MIT license and upstream notices are retained. The Intercom sidechannel
snapshot includes its own license and upstream revision metadata.

The bundled SQLite FTS5 extension is public-domain SQLite code. It supplies the same
search module on Node builds that omit FTS5. [SQLite component and build notes](../vendor/sqlite-fts5/README.md)
