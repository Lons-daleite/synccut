# 运行组件

应用启动时从自身目录向上寻找 `runtime`。从源码运行时，将以下组件放到本目录。

- `ffmpeg/ffmpeg.exe` 和 `ffmpeg/ffprobe.exe`。用于素材导入、预览、抽帧与导出。本机测试包使用 FFmpeg n8.1.2-50-g1a748fe2cd-20260901。如果提供 `ffmpeg/ffprobe-index.exe`，应用可用它专门读取 H.264 的帧时间戳。
- `python/python.exe`。放置完整的 64 位 CPython 3.12 运行目录，包含标准库、DLL 及依赖。将 NumPy 2 和 OpenCV 安装到该运行目录的 `Lib/site-packages`。本机测试组合为 Python 3.12.16、NumPy 2.5.4 和 OpenCV 5.0.0。

应用的匹配算法在 `SyncCut/worker`。Python 负责加载内置算法、调用 FFmpeg 和运行 NumPy／OpenCV。便携包会复制上述运行组件及其中附带的许可证文件。

项目自有代码适用 [PolyForm Noncommercial 1.0.0](../LICENSE)。随包的 FFmpeg、Electron、CPython、NumPy 和 OpenCV 分别适用各自的许可证，相关文本附在各自的运行目录或 Python 包元数据中。

打包进应用的 React、React DOM、Scheduler 和 Zod 许可证位于便携包的 `resources/app/third-party`。

对外分发包含 FFmpeg 的便携包前，需备齐随包二进制对应的源码、构建资料和许可声明。单独发布应用源码时，使用者可自行准备运行组件。
