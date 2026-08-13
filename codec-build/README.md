# codec-build

`public/codecs/joraw.{js,wasm}` 的构建源。产物由未经修改的上游 LibRaw 加
`joraw_wrapper.cpp` 一个文件构成，来源与哈希记在 `public/codecs/NOTICE.txt`。

## 构建

```bash
LIBRAW_SRC=/path/to/LibRaw EMSDK=/path/to/emsdk ./build.sh
```

需要一份 LibRaw checkout（`git clone https://github.com/LibRaw/LibRaw.git`）和
一份已 `install`+`activate` 的 emsdk。脚本会把 `.o` 缓存在 `obj/`，改动 wrapper
后重跑只会重新链接。

## 与 LibRaw-Wasm 的 compileLibraw.sh 的差异

- 不走 autotools。上游脚本依赖 `libtoolize` / `autoreconf`，在 Windows 上不可用；
  这里直接用 `emcc` 编译 `src/**/*.cpp`。
- 不链接 lcms2。wrapper 从不调用 `dcraw_process()`，色彩管理路径不会被走到。
- 排除 `src/**/*_ph.cpp`。它们是 LibRaw 的 placeholder 实现，上游的 `Makefile.am`
  同样不列入；与真实实现一起编译会产生重复符号。
- 单线程（`-DLIBRAW_NOTHREADS`），因此部署不需要 COOP/COEP 响应头。

## wrapper 导出什么

只导出套壳需要的东西，且刻意不调用 `dcraw_process()`：

| 成员 | 内容 |
|---|---|
| `getRawImage()` | 未去马赛克的 CFA 数组，尺寸为 `raw_width × raw_height`（含遮蔽边与 tile padding） |
| `metadata().sizes` | `raw_width/raw_height`、可见区 `width/height`、`left_margin/top_margin` |
| `metadata().idata` | `filters`、`cdesc`、`colors`、`xtrans` |
| `metadata().cfa` | 可见区左上 2×2 的 CFA，已按 `cdesc` 映射成 DNG CFAPattern 值 |
| `metadata().levels` | `effective_black_2x2`（含 cblack block 展开）与 `effective_white` |
| `librawVersion()` | LibRaw 版本串 |

`cfa` 和 `effective_black_2x2` 都以**可见区左上角**为原点，与 LibRaw 的
`COLOR(row, col)` 一致，因此裁切到可见区后它们仍然成立。
