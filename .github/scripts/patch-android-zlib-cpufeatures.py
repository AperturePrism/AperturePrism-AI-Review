"""为 Android 交叉编译补上 NDK cpufeatures 的实现。

Node 自带的 zlib（zlib-ng）在 OS=="android" 时定义 ARMV8_OS_ANDROID，
其 cpu_features.c 会调用 android_getCpuFeatures()。该符号由 NDK 的
sources/android/cpufeatures/cpu-features.c 提供：Node 的 common.gypi 只加了
头文件搜索路径，没有把实现编进链接，导致链接 node 时报
`undefined symbol: android_getCpuFeatures`。

gyp 的 sources 不能使用绝对路径（会生成 obj.target/zlib/<绝对路径>.o 这种
伪路径），这里先把 NDK 源文件复制到 deps/zlib，再以相对路径加入
zlib_arm_crc32 目标。必须在 ./android-configure 之前执行。
"""

from pathlib import Path
import os
import shutil
import sys

ndk = os.environ.get("ANDROID_NDK_HOME", "").strip()
if not ndk:
    print("ANDROID_NDK_HOME is not set", file=sys.stderr)
    sys.exit(1)

cpufeatures_dir = Path(ndk) / "sources" / "android" / "cpufeatures"
for name in ("cpu-features.c", "cpu-features.h"):
    source = cpufeatures_dir / name
    if not source.is_file():
        print(f"missing {source}", file=sys.stderr)
        sys.exit(1)
    shutil.copyfile(source, Path("deps/zlib") / name)

path = Path("deps/zlib/zlib.gyp")
text = path.read_text().replace("\r\n", "\n")

anchor = (
    "                ['OS==\"android\"', {\n"
    "                  'defines': [ 'ARMV8_OS_ANDROID' ],\n"
    "                }],\n"
)

replacement = (
    "                ['OS==\"android\"', {\n"
    "                  'defines': [ 'ARMV8_OS_ANDROID' ],\n"
    "                  'sources': [ '<(ZLIB_ROOT)/cpu-features.c' ],\n"
    "                }],\n"
)

count = text.count(anchor)
if count != 1:
    print(f"expected exactly one anchor in zlib.gyp, got {count}", file=sys.stderr)
    sys.exit(1)

path.write_text(text.replace(anchor, replacement))
print("patched deps/zlib/zlib.gyp with NDK cpufeatures sources")
