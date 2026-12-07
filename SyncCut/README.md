# 同频剪 · SyncCut

让两个视频，落在同一条时间线上。

同频剪是一款 Windows 桌面应用。它将参考视频 A 与多个源视频 B 按画面匹配，在时间线上生成可审核和编辑的草稿，并导出视频。

- **整帧匹配**支持整段变速与保持原速两种策略。应用从原视频解码灰度帧，使用内置的画面特征检索 B，再按实际帧时间戳核验候选。
- **区域匹配**支持指定画面区域与关键帧。
- 审核候选后可生成草稿，同步预览 A、B，并编辑片段和音轨。导出支持 MP4、MKV、H.264 和 H.265。
- 应用可打开 `.bidui` 和旧版工程。工程文件引用原视频路径，移动工程时请一并保留其素材。

## 运行 Windows 便携测试包

完整解压后双击 `启动同频剪测试版.cmd`。首次运行测试版时，设置、缓存和恢复副本保存在 `%LOCALAPPDATA%\SyncCut-Independent`。从旧版升级会继续使用已有的数据目录。默认运行组件随包位于 `runtime`，也可在软件设置中指定 FFmpeg、FFprobe 和 Python 路径。

旧项目中的匹配报告、已采用片段和草稿可以继续使用。重新匹配会使用内置引擎。首次匹配会建立相应的帧、特征和结果缓存。

## 从源码构建

在 Windows x64 上安装 Node.js 和 npm。按[运行组件说明](../runtime/README.md)准备上一级的 `runtime`，然后在含有 `package.json` 的 `SyncCut` 目录打开 PowerShell，执行以下命令。`npm start` 会构建并启动应用。

```powershell
npm ci
npm start
```

如果要生成本地可双击启动的 `release/current/SyncCut.exe`，安装依赖并准备运行组件后，在同一目录运行 `npm run package:local`。需要自带运行组件的测试包时，执行以下命令。

```powershell
npm run build
node scripts/package.mjs --portable
```

测试包输出到 `release/independent`，可传入另一个空目录作为输出路径。

## 许可证

同频剪的项目自有代码采用 [PolyForm Noncommercial 1.0.0](../LICENSE)。可按条款作非商业使用、修改和分发。商业用途需取得适用的授权。

第三方组件适用各自的许可证。随包组件见[运行组件说明](../runtime/README.md)。

## 运行回归测试

准备运行组件后，在本目录生成测试用的几何画面及变帧率素材，再执行测试。

```powershell
& ../runtime/python/python.exe tools/m0_fixture.py
& ../runtime/python/python.exe tools/m1_fixture.py
npm test
& ../runtime/python/python.exe -I -B tests/match-imported-pts.py
```
