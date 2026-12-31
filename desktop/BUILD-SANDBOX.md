# How this was built in the agent sandbox (not part of the product)

The sandbox has no root, no Rust, and no webkit/gtk dev headers. On a normal
machine use BUILD.md instead; this file only records the workaround so a later
run can reproduce the build here.

1. Rust: `curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal`
2. Headers: 402 Ubuntu 22.04 .debs under /workspace/debs/dl, extracted to a
   sysroot:  `for f in dl/*.deb; do dpkg-deb -x $f /tmp/sysroot; done`
   (extract into /tmp, not /workspace: /workspace is rclone-over-S3 and is very
   slow for many small files. The same extraction took 12s in /tmp and minutes
   on /workspace.)
3. Build env:
   export PKG_CONFIG_SYSROOT_DIR=/tmp/sysroot
   export PKG_CONFIG_PATH=/tmp/sysroot/usr/lib/pkgconfig:/tmp/sysroot/usr/lib/x86_64-linux-gnu/pkgconfig:/tmp/sysroot/usr/share/pkgconfig
   export CARGO_NET_OFFLINE=true   # after pre-fetching crates with curl if cargo stalls
4. Cargo needed ~111 crates that its own downloader never finished; fetching
   them directly worked: for each name+version in Cargo.lock, put
   https://static.crates.io/crates/<name>/<name>-<version>.crate into
   ~/.cargo/registry/cache/index.crates.io-*/
5. Running it needs the 4.1 runtime, which the sandbox does not have installed:
   build /tmp/mergedlib as a hardlink copy of /usr/lib/x86_64-linux-gnu
   (`cp -al`), copy in libwebkit2gtk-4.1.so*, libjavascriptcoregtk-4.1.so*,
   libsoup-3.0.so* and the webkit2gtk-4.1 helper dir, then run under
   bwrap --bind /tmp/mergedlib /usr/lib/x86_64-linux-gnu
   with LD_LIBRARY_PATH=/tmp/mergedlib. Without the helper dir WebKit dies with
   "Unable to spawn WebKitNetworkProcess"; without dropping the sysroot from
   LD_LIBRARY_PATH, mesa and the DRI drivers mismatch and the window never maps.
6. Screenshots: Xvfb :99, then scrot.
