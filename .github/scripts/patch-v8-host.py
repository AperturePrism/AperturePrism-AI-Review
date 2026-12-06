"""为 Android 交叉编译补上 V8 的 Linux host trap-handler 源文件。

V8 的 v8.gyp 用 OS=="android" 判断 host 工具，导致从 Linux x64 交叉编译
arm64 Android 时，host 端 mksnapshot 缺少 handler-inside-posix.cc、
handler-outside-posix.cc 与 handler-outside-simulator.cc，链接报
TryHandleSignal / RegisterDefaultTrapHandler / ProbeMemory 未定义。

必须在 ./android-configure 之前执行。
"""

from pathlib import Path
import sys

path = Path("tools/v8_gypfiles/v8.gyp")
text = path.read_text().replace("\r\n", "\n")

anchor = (
    "            ['OS==\"win\"', {\n"
    "              'sources': [\n"
    "                '<(V8_ROOT)/src/diagnostics/unwinding-info-win64.cc',"
)

block = (
    "            ['_toolset==\"host\" and host_os==\"linux\" and host_arch==\"x64\" "
    "and OS==\"android\" and v8_enable_webassembly==1', {\n"
    "              'sources': [\n"
    "                '<(V8_ROOT)/src/trap-handler/handler-inside-posix.cc',\n"
    "                '<(V8_ROOT)/src/trap-handler/handler-outside-posix.cc',\n"
    "              ],\n"
    "              'conditions': [\n"
    "                ['v8_target_arch==\"arm64\"', {\n"
    "                  'sources': ['<(V8_ROOT)/src/trap-handler/handler-outside-simulator.cc'],\n"
    "                }],\n"
    "              ],\n"
    "            }],\n"
)

count = text.count(anchor)
if count != 1:
    print(f"expected exactly one anchor, got {count}", file=sys.stderr)
    sys.exit(1)

path.write_text(text.replace(anchor, block + anchor))
print("patched tools/v8_gypfiles/v8.gyp for Linux host trap-handler sources")
