# DNG Shell Lab

纯浏览器 DNG 壳库、脱数组与直接套壳原型。照片文件只在本地浏览器中处理，不上传服务器。

## 本地运行

```powershell
pnpm install
pnpm dev -- --port 4173
```

打开 `http://127.0.0.1:4173/`。

仓库包含 GitHub Pages 工作流。在仓库设置中将 Pages 来源设为 GitHub Actions 后，到 Actions 手动运行 `Deploy GitHub Pages` 即可部署；每次推送 `main` 都会由 `Verify` 工作流验证构建。

包含源码与预构建 `dist` 的完整发布包位于 `releases/Jiangtherapee_negative_wrapper-0.1.0.zip`。

## 当前能力

- 读取 classic TIFF DNG 和 SubIFD 树。
- 从主 CFA/LinearRaw IFD 删除 strip/tile payload，导出 `DNGSHL1`。
- 将本地壳包保存到 IndexedDB，或使用公开 CC0 壳库。
- 首屏只读取 `catalog.json`；公开 `.dngshell` 由用户在界面选择，并在下载或生成时懒加载到浏览器内存缓存。
- 未压缩 16-bit strip DNG 直接读取，不经过 codec。
- 压缩 RAW 通过独立 worker 中的 LibRaw WASM 执行 `unpack()`，直接取得未去马赛克 `uint16` CFA 数组。
- 已接入 `4knewjiangtherapee` 中验证过的 Sony cRAW HQ / ARW6 解码构建，同时保留该 LibRaw 构建支持的其他格式。
- 自动处理目标大小端、几何标签、CFA、storage tags 和失效 digest。
- 输出使用单个未压缩 `uint16` strip，保留目标壳的 BlackLevel、WhiteLevel 和色彩配置。

## Codec 冒烟测试

```powershell
pnpm smoke:codec -- "C:\path\to\input.raw"
```

测试会在 Node.js 中载入与浏览器相同的 `joraw.js/.wasm`，调用 `getRawImage()`，并校验返回样本数是否等于 `raw_width × raw_height`。

## 明确限制

- 当前只输出单平面 Bayer/CFA DNG；三平面、X-Trans、浮点 RAW 不能直接套入 Bayer 壳。
- Classic TIFF 壳要求恰好一个主 RAW IFD；暂不支持 BigTIFF。
- 对无法从 TIFF 容器读出 CFA phase 的厂商 RAW，当前按目标壳 CFA 处理；Sony ARW/DNG 的 CFA 标签可直接保留。
- 24 MP 解码数组约 48 MB；96 MP 约 192 MB。worker 会在解码后终止，但封装阶段仍需要数组和输出缓冲同时驻留。
- 公开部署前必须按选择的 LibRaw 许可证补齐对应源码、构建脚本与修改记录。当前 codec 的来源和哈希见 `public/codecs/NOTICE.txt`。

This product includes DNG technology under license by Adobe.
