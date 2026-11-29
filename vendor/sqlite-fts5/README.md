# SQLite FTS5

Rocket uses SQLite's built-in FTS5 when available. The shared libraries in this directory register the same module
on Node builds that omit it, including Node 22.13.0 and 23.11.0. They use the host SQLite extension API and open
the same database files.

The public-domain `source/fts5.c` is the marked FTS5 translation unit from the SQLite 3.51.3 amalgamation.
`source/sqlite3.h` and `source/sqlite3ext.h` come from the same release. The component files preserve their
original copyright disclaimers. [SQLite project and license](https://sqlite.org/copyright.html)

Rebuild with `node scripts/build-fts5.mjs <output>` on macOS with Clang and Zig. The build uses the normal
SQLite loadable extension entry points. Rocket disables extension loading on each connection after registration.
