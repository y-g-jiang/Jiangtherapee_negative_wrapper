# DNG Shell Lab

纯浏览器 DNG 壳库、脱数组与直接套壳原型。照片文件只在本地浏览器中处理，不上传服务器。

## 运行

本地：

```powershell
pnpm install
pnpm dev -- --port 4173
```

打开 `http://127.0.0.1:4173/`。

部署成网页：`.github/workflows/deploy-pages.yml` 是手动触发的（`workflow_dispatch`）。
在仓库 Settings → Pages 把来源设为 GitHub Actions，再到 Actions 跑一次即可。

**部署到线上不改变隐私性**：LibRaw 编译成 WebAssembly 在浏览器的 Web Worker 里解码，
套壳、改 IFD、生成文件全在内存中完成，服务器只负责把静态文件发过来。这个程序没有后端
可以上传照片。

包含源码与预构建 `dist` 的完整发布包位于 `releases/Jiangtherapee_negative_wrapper-0.6.0.zip`，
其中的 `codec-build/` 是 wasm 的构建源，随包分发以满足 LibRaw 的 LGPL 要求。

`releases/Jiangtherapee_negative_wrapper-0.1.0.zip` 是本轮正确性修复之前的包，仅作历史保留：
它的套壳会对 12-bit 壳（例如 PENTAX K-r）产出无法解析的 DNG，不要用它出片。

## 目标相机

界面首屏是目标相机卡片，每张用它**真实的 CFA 排布**作标识：

| 目标 | 尺寸 | CFA | 壳 |
|---|---|---|---|
| FUJIFILM GFX 100 | 11648×8736（102 MP） | **GBRG** | 198 KB |
| Hasselblad X1D | 8280×6208 | RGGB | 155 KB |
| Canon EOS 5D Mark III | 5920×3950 | RGGB | 212 KB |
| Leica Q2 | 8424×5632 | **GBRG** | 182 KB |
| Sony ILCE-7M5 | 7030×4684 | RGGB | 228 KB |

其余壳（含 CC0 样本与自制壳）收在「更多壳」里。选定目标与像素源后，套壳前会给出
一份体检：尺寸、CFA、位深、电平四项各自列出源与壳的实际数值，并说明输出会是什么，
例如「映射到壳电平会压缩动态范围，约丢 2.0 bit」。

> 在 Adobe 系列软件里把颜色配置文件选为 **Camera Matching**，可以完全利用目标机色彩。

## 跨相机色彩

DNG 的色彩链分两段，套壳时它们属于不同的相机：

| 标签 | 是什么 | 跟谁走 |
|---|---|---|
| `ColorMatrix1/2`、`ForwardMatrix1/2` | **相机标定**，描述某个传感器的光谱响应 | 跟**像素**走（源） |
| `HueSatMap`、`LookTable`、色调曲线 | **风格**，工作在 profile 空间，与哪台传感器无关 | 跟**壳**走（目标） |

所以套壳时把源相机的标定写进输出，壳的风格表原样保留，**像素一个字节不动**：

- DNG 源直接读容器内置的 `CM1/CM2`；厂商 RAW（ARW/RW2/CR2…）容器里没有色彩标签，
  改用 LibRaw 按机型查 `adobe_coeff` 得到的 `cam_xyz` 与 `cam_mul`。**容器优先，撞库兜底**。
- 查表只有一份 D65 标定，此时两个光源槽填同一矩阵——否则壳剩下的那一份会让转换器
  在两台相机之间插值。
- 源没有 `ForwardMatrix` 时删掉壳的那一份，转换器回退到 `inv(ColorMatrix)`；风格表不受影响。

实测（→ Leica Q2 壳，与源相机自身渲染比色度偏差）：

| 源 | 套壳但不改标定 | 标定跟像素走 |
|---|---|---|
| Sony A7M5（ARW，撞库） | 0.7059 | **0.0000** |
| Panasonic S5M2（RW2，撞库） | 1.0654 | **0.0207** |
| Pentax K-r（DNG，双光源） | 0.3390 | **0.0083** |

**为什么不搬像素**：把像素变换到目标相机空间需要跨通道混合，而马赛克每个位置只有一个
通道值，插值补全会让各通道高频被不同系数缩放，破坏 demosaic 依赖的色差恒定假设——实测
三种施加策略都带来约 16 倍色度高频。逐通道增益倒是不跨通道，但它会被配套改写的
`AsShotNeutral` 完全抵消（实测两者渲染差异 9.0e-3，而待修正的误差是 3.4e-1）：白平衡
就是除以中性点，任何逐通道操作都会被它吸收。完整 3×3 的实现保留在
`src/color-transfer.ts`（三种施加策略），默认不启用。

## 批量

像素源可以多选。多于一张时会先让你指定一个输出文件夹（File System Access API），
然后**逐张排队处理并直接写入该文件夹**，界面上按张显示进度与结果；某一张失败只记录
原因，不中断整批。Firefox / Safari 没有这个 API，会自动退回逐张下载。

刻意串行：单张 45 MP 的解码数组约 90 MB，加上输出缓冲会同时占用 180 MB 上下，并行
几张是让标签页崩掉的最快方式。体检面板按第 1 张预判，每张在处理时仍会实际判定。

## 当前能力

- 读取 classic TIFF DNG 和 SubIFD 树（含 Exif / GPS / Interop 子 IFD）。
- 脱壳删除**全部图像 payload**：主 RAW 与所有预览。壳只保留被 TIFF 结构引用的字节，
  因此不含任何照片内容，tiled DNG 的 tile 间隙填充也不会被带走——否则输出文件会被
  钉在原始尺寸上（实测 Leica Q2 壳的输出因此从 76 MB 降到 25 MB）。
- 记录壳的 BlackLevel（SHORT/LONG/RATIONAL 三种类型）、BlackLevelRepeatDim、
  WhiteLevel 与 BitsPerSample。
- 套壳时**从写入的像素现算一张新缩略图**（2×2 binning + 壳的 AsShotNeutral 白平衡 +
  sRGB 编码）并写入 IFD0，SubIFDs 收敛到唯一的 RAW IFD。这样文件里的缩略图反映的是
  实际像素，而不是壳那张照片。
- 将本地壳包保存到 IndexedDB，或使用公开 CC0 壳库。本地壳库不可用（隐私窗口、存储被
  拦截）时不影响公开壳。
- 首屏只读取 `catalog.json`；公开 `.dngshell` 由用户在界面选择，并在下载或生成时懒加载到浏览器内存缓存。
- 未压缩 16-bit strip DNG 直接读取，不经过 codec。
- 压缩 RAW 通过独立 worker 中的 LibRaw WASM 执行 `unpack()`，直接取得未去马赛克 `uint16` CFA 数组。
- codec 由**未经修改的上游 LibRaw 0.22.0** 构建（含 Sony ARW6 / cRAW HQ、Nikon HE 等
  上游已支持的格式），构建源与说明见 [`codec-build/`](codec-build/)。
- 按 LibRaw 报告的可见区裁切，去掉遮蔽边与 tile padding；裁切自可见区原点开始，
  因此不移动 CFA phase。少数解码路径若未给出可见区，则按边缘统计判定 padding。
- CFA phase 取自 LibRaw 的 `filters`/`cdesc`，以可见区左上角为原点。
- 像素按 2×2 CFA 位置逐通道线性映射到目标壳的 BlackLevel/WhiteLevel，壳的电平标签与
  色彩配置保持不变。源或壳缺少电平时不做映射，界面上会明确标出走的是哪一条。
- 自动处理目标大小端、几何标签、CFA、storage tags 和失效 digest。
- 输出使用单个未压缩 16-bit strip，并相应改写 BitsPerSample。
- 删除壳的 OpcodeList1/2/3——它们是壳相机的镜头与坏点校正，不适用于另一台相机的像素。

## 验证

```powershell
node --experimental-strip-types scripts/verify-shell.mjs
node --experimental-strip-types scripts/make-shell.mjs "C:\path\to\shell-source.dng"
node --experimental-strip-types scripts/verify-roundtrip.mjs "C:\path\to\input.ARW"
pnpm smoke:codec -- "C:\path\to\input.raw"
```

- `verify-shell.mjs` 用合成像素套真实壳，再用**独立实现的** TIFF 解析器回读，
  校验位深、压缩、几何、CFA、OpcodeList、电平映射与像素。
- `verify-roundtrip.mjs` 走完整链路：解码真实 RAW → 套壳 → 把产出的 DNG 交回
  **LibRaw** 解析，逐像素比对电平映射结果。用 LibRaw 而不是本项目自己的读取器做基准，
  是为了避免用写入方自己的读取器验证写入方。
- `make-shell.mjs` 把一张 DNG 脱成壳、写进 `public/shells/` 并登记到 `catalog.json`，
  同时报告壳里还留着哪些可识别元数据。
- `smoke:codec` 载入与浏览器相同的 `joraw.js/.wasm`，打印 raw/可见区尺寸、margin、
  CFA 与电平。

## 明确限制

- 当前只输出单平面 Bayer/CFA DNG；三平面、X-Trans、浮点 RAW 不能直接套入 Bayer 壳
  （codec 会明确报错而不是静默产出错误结果）。
- Classic TIFF 壳要求恰好一个主 RAW IFD；暂不支持 BigTIFF。
- 源动态范围大于壳时，电平映射会丢精度（例如 15871 级映射到 K-r 壳的 3966 级约丢 2 bit）；
  反方向无损。这是选定的语义：壳的标签一个字节不动。
- 壳保留的元数据若落在 RAW payload 之后，输出会在原 payload 位置留下空洞
  （PENTAX K-r 壳约 11.8 MB，三个主力壳无此问题）。要消除它得重定位全部条目偏移，
  收益不抵风险，暂不做。
- 脱壳会删除 `Artist` 与 `Copyright`：署名与版权属于拍摄那张原片的人，不该随壳
  传进别人做的每一个文件。其余 EXIF 全部保留，**包括机身与镜头序列号、拍摄时间**，
  它们会被每一张套壳输出继承——例如 Leica Q2 壳带 `5353060` 与 2019-02-26，
  Canon EOS 5D Mark III 壳带 `152028000107` 与 `EF85mm f/1.8 USM`。这是刻意保留的：
  壳要像一台真实相机的文件。`make-shell.mjs` 会报告删掉了什么、还留着什么。
- 缩略图用 2×2 binning 生成，只做白平衡与 sRGB 编码，不套用壳的色彩矩阵，因此色彩是
  近似的；它的用途是确认内容与方向，不是校色。
- 24 MP 解码数组约 48 MB；96 MP 约 192 MB。worker 会在解码后终止，但封装阶段仍需要数组和输出缓冲同时驻留。
- codec 的来源、哈希、构建方式与许可见 `public/codecs/NOTICE.txt`。

This product includes DNG technology under license by Adobe.
