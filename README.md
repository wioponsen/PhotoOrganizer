# 本地相册整理

纯本地运行的 Windows 桌面相册整理软件：为多个文件夹里的照片建立索引，按时间线浏览，用 AI 做语义搜索、自动标签、人脸人物和宠物分组，并找出重复/相似照片，最终可按模板整理或导出——**所有数据与 AI 推理都在本机完成，不上传任何照片**。

## 技术栈

- **桌面框架**：Electron 45 + electron-vite 6 + TypeScript 5
- **界面**：Vue 3 + Vue Router + Pinia + @tanstack/vue-virtual
- **存储**：SQLite（better-sqlite3，WAL 模式，迁移框架）
- **图像处理**：sharp（libvips）
- **EXIF**：exifr
- **本地 AI 推理**：ONNX Runtime（onnxruntime-node，可选 DirectML GPU 加速）

## 快速开始

### 使用安装包
运行 `release/PhotoOrganizer-0.1.0-win-x64.exe` 安装（可自选安装目录），首次启动后添加照片文件夹即可。

### 从源码运行

```bash
npm install          # 安装依赖
npm run dev          # 开发模式（HMR）
npm run build        # 构建到 out/
npm run preview      # 以构建产物启动
npm run typecheck    # 主进程 + 渲染层类型检查
npm test             # 单元测试（vitest）
npm run package      # 打包 Windows NSIS 安装包到 release/（需在 Windows 上运行）
npm run package:dir  # 只生成 release/win-unpacked 目录，不生成安装包
```

> 打包时 `postinstall` 会运行 `scripts/patch-electron-builder.cjs` 给 electron-builder 打两处 Windows 兼容补丁，并只分发 win x64（`scripts/after-pack.cjs` 会裁剪其它平台的原生二进制与多余语言包）。

## AI 模型

模型不随安装包分发，按需在「AI 模型与设置」页下载并保存在 `<安装目录>\models\`（安装目录不可写时回退到用户数据目录）：

| 模型 | 用途 | 大小 |
|---|---|---|
| Chinese-CLIP ViT-B/16 | 语义搜索、AI 自动标签 | 约 182 MB |
| SCRFD 10G + ArcFace R50 | 人脸检测与人物分组 | 约 191 MB |
| RF-DETR Nano + DINOv2 | 宠物检测与个体分组 | 约 98 MB |

- 默认使用镜像站 `https://hf-mirror.com`，可自行修改或恢复官方源。
- 推理默认纯 CPU；可在设置中开启 GPU 加速（Windows DirectML），不可用时自动回退 CPU。
- 模型升级时会自动清空旧的人脸 / 宠物结果，并在后台重新识别。

## 数据位置（Windows）

- 数据库：`%APPDATA%\photo-organizer\library.db`
- 缩略图与预览缓存：`%APPDATA%\photo-organizer\cache\{thumbs,previews}\`
- AI 模型：`<安装目录>\models\`（不可写时回退 `%APPDATA%\photo-organizer\models`）
- 每日备份：`%APPDATA%\photo-organizer\backup\library-YYYYMMDD.db`（保留 7 份）

## 目录结构（简）

```
src/
  main/        主进程：数据库、IPC、扫描/缩略图 Worker、AI / 人脸 / 宠物 / 整理等服务
  preload/     contextBridge 暴露 window.api
  renderer/    Vue 3 界面（views/、components/、stores/）
  shared/      共享类型与规则引擎
resources/     图标与模型清单 model-manifest.json
scripts/       打包前后处理脚本
tests/         vitest 单元测试
docs/          设计与开发文档
```

## 许可证与第三方模型

- 本软件代码：MIT。
- Chinese-CLIP：Apache-2.0（OFA-Sys）；DINOv2：Apache-2.0（Meta，微调权重来自 CatScan）；RF-DETR Nano：Apache-2.0（Roboflow）。
- SCRFD / ArcFace R50（InsightFace buffalo_l，WebFace600K 预训练）：仅供非商业研究用途，商用前请自行确认授权。
