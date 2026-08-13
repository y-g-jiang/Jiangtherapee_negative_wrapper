# DNG Shell Lab 正确性修复设计

日期：2026-08-13
分支：`fix/dng-levels-geometry-opcodes`

## 背景

本项目把一张 DNG 拆成「壳」（除 RAW payload 外的全部字节）与「瓤」（CFA 像素），
再把另一台相机的像素套进这个壳。审查发现 5 个会导致输出 DNG 错误或损坏的缺陷，
其中 1 个属于「输出整幅报废」级别。

本文档记录缺陷、实测证据与修复方案。

## 实测证据

用当前仓库内的 `public/codecs/joraw.js/.wasm` 在 Node 下对三个真实文件取样：

| 文件 | raw 尺寸 | LibRaw 报 width×height | 边缘区实测 | 判定 |
|---|---|---|---|---|
| PENTAX K-r（CC0，raw.pixls.us） | 4352×2868 | **4309**×2868 | 右 43 列均值 64，内部均值 3732 | 光学黑区，被正确排除 |
| Panasonic DC-S5M2 RW2 | 6008×4008 | 6008×4008 | 右 8 列均值 511.9，内部 511.5 | 真实像素，LibRaw 正确 |
| Sony ILCE-7M5 ARW | 7168×5120 | 7168×5120 | 右均值 102.7（含 7168 个精确 0），底均值 18.6 | tile padding，sizes 未修正 |

K-r 右侧 43 列的均值 64 与 `catalog.json` 中 K-r 的 BlackLevel `[64,63,63,64]` 一致，
说明 `imgdata.sizes.width` 是可信的可见宽度。

三个文件的 `left_margin` / `top_margin` 实测均为 0，且与是否已 `unpack()` 无关。
因此**从左上角裁切不会移动 CFA phase**，裁切与 CFA 两个问题解耦。

`libraw_wrapper.cpp` 中对 `idata.filters`、`cdesc` 的绑定不存在（grep 零命中），
因此当前 codec 无法提供 CFA phase。

## 缺陷清单

### D1 BitsPerSample 不改写（最严重）

`rewriteRawStorage()` 把 Compression 改为 1 并写入 16-bit 数据，但从不改标签 258。
PENTAX K-r 壳的 BitsPerSample 为 12，输出 DNG 会声称自己是 12-bit 打包数据，
解析器按 12-bit 读 16-bit 流，整幅图错位报废。

三个公开壳中 DJI 两个为 16（恰好正确），K-r 为 12（必然报废）。

### D2 脱壳不读 BlackLevel

`extractDngShell()` 中 `blackLevel` 硬编码为 `null`，从未读取标签 50714。
仓库自带的 3 个 `.dngshell` 由仓库外的脚本生成、manifest 中带有 blackLevel，
但用户在浏览器里自己脱的壳恒为 `null`，导致 D3 无法工作。

### D3 黑白电平不传递

`raw-codec.worker.ts` 已计算并回传 `blackLevels` / `whiteLevel`，
`raw-source.ts` 组装 `DecodedPixelSource` 时将其丢弃，
套壳时直接沿用壳的电平，源与壳电平不同即产生抬黑与动态范围错误。

### D4 不裁切可见区

worker 使用 `getRawImage()` 返回的 raw 尺寸，未使用 `metadata.width/height`，
输出包含光学黑区或 tile padding。

### D5 OpcodeList1/2 残留

`rewriteRawStorage()` 的删除集合只含 51022（OpcodeList3），
保留了 51008 / 51009，壳相机的暗角、畸变、坏点映射会被套用到另一台相机的像素上。

## 修复顺序

先重建 codec，再修 TS 层。

理由：D4 依赖可信的可见区尺寸，而现有 joraw 已经在 A7M5 上自证 `sizes` 不可信；
验证 TS 层修复也需要一个独立可信的解析器作基准，用被测 codec 当基准是循环论证。

### 阶段 B：用 LibRaw 官方源码重建 codec

- 源：LibRaw 官方 master（0.22.0，HEAD `e419de0`，已含 ARW6 支持）
- 工具链：emsdk（新装）
- 绕开原 `compileLibraw.sh` 的 autotools + lcms2 路线（Windows 上不可用），
  直接用 `emcc` 编译 `src/**/*.cpp`，`-DNO_LCMS`，使用 emscripten 内置 zlib / libjpeg port
- 新 embind wrapper 在原有基础上增加导出：
  `idata.filters`、`idata.cdesc`、`idata.xtrans`、`sizes.width/height/raw_width/raw_height`、
  `sizes.left_margin/top_margin`、`sizes.iwidth/iheight`、`sizes.flip`
- 构建后立即用 A7M5 / S5M2 / K-r 三个文件实测 sizes、filters 与格式支持

风险：若官方 LibRaw 不支持某个格式而旧 joraw 支持，需保留旧 codec 作回退。

### 阶段 A：TS 层修复

**A1（对应 D1）** `rewriteRawStorage()` 一并把标签 258 改写为 16，并校验 SamplesPerPixel 为 1。

**A2（对应 D2）** `extractDngShell()` 读取 50714 BlackLevel、50713 BlackLevelRepeatDim、
50717 WhiteLevel 写入 manifest。50714 需处理 SHORT / LONG / RATIONAL 三种类型
（DJI 壳为 RATIONAL，K-r 壳为 SHORT），格式与既有 3 个公开壳的 manifest 对齐。

**A3（对应 D3）** worker 的电平接入 `DecodedPixelSource`，套壳时按 2×2 CFA 位置逐通道线性映射：

$$
\text{out} = (\text{in} - b_{\text{src}}[c]) \cdot
\frac{w_{\text{shell}} - b_{\text{shell}}[c]}{w_{\text{src}} - b_{\text{src}}[c]}
+ b_{\text{shell}}[c]
$$

结果 clamp 到 $[0, 65535]$ 并取整。壳的电平标签保持不变。

方向性代价：源动态范围大于壳时丢精度（A7M5 的 15871 级映射到 K-r 壳的 3966 级约丢 2 bit），
反方向无损。这是选定的语义，不是缺陷。

**A4（对应 D4）** 用官方 LibRaw 的 `sizes.width/height` 按 stride = `raw_width` 裁左上角。
当 `width == raw_width` 时启用 padding 自动检测：判据为**行/列中位数低于黑电平的一半**。
不使用「全 0」判据——实测 A7M5 的 padding 区并非全 0（均值 102.7，混有 513 附近的值），
而中位数判据对 A7M5 的 padding 成立、对 S5M2 那 8 列真实像素不成立。

**A5（对应 D5）** 删除集合加入 51008、51009。

## 验证

用阶段 B 构建的官方 LibRaw 解码输出的 DNG，与源像素比对：

- 关闭电平缩放时，输出应与源像素逐位相等
- 开启电平缩放时，输出应等于 A3 公式的结果
- 覆盖 K-r 壳（12-bit、大端、BGGR）与 DJI 壳（16-bit、小端、RGGB）
- 校验输出的 BitsPerSample、尺寸、CFAPattern、OpcodeList 是否已删除

验证以 Node 脚本实现，可进 CI。

## 明确不在本次范围

- 三平面、X-Trans、浮点 RAW 套入 Bayer 壳
- BigTIFF 壳
- 多主 RAW IFD 壳
- 若官方 LibRaw 的 `sizes` 对某机型仍不给可见区，该机型解码器本身的修复
