// DNG Shell Lab codec wrapper.
//
// Exposes exactly what the shell wrapper needs from LibRaw: the undemosaiced
// CFA array, the visible-area geometry, the CFA phase, and the black/white
// levels. Deliberately never calls dcraw_process().
//
// Built against unmodified upstream LibRaw. See README.md for the build.

#include <emscripten/bind.h>
#include <emscripten/val.h>

#include <cstdint>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

#include "libraw/libraw.h"

using emscripten::val;

namespace {

template <typename T>
val makeArray(const T *values, int count) {
  val array = val::array();
  for (int index = 0; index < count; index += 1) array.set(index, values[index]);
  return array;
}

// LibRaw colour index -> DNG CFAPattern value.
// LibRaw uses 0..3 with 3 being the second green of an RGBG mosaic; cdesc
// carries the actual letters, so map through it rather than assuming RGGB.
int dngColorFromLetter(char letter) {
  switch (letter) {
    case 'R': return 0;
    case 'G': return 1;
    case 'B': return 2;
    case 'E': return 1;  // second green
    case 'C': return 3;
    case 'M': return 4;
    case 'Y': return 5;
    default: return -1;
  }
}

}  // namespace

class RawCodec {
 public:
  RawCodec() = default;

  ~RawCodec() { processor_.recycle(); }

  void open(val jsBuffer, val /*settings*/) {
    processor_.recycle();
    unpacked_ = false;

    buffer_ = emscripten::convertJSArrayToNumberVector<uint8_t>(jsBuffer);
    if (buffer_.empty()) throw std::runtime_error("empty input buffer");

    const int ret = processor_.open_buffer(buffer_.data(), buffer_.size());
    if (ret != LIBRAW_SUCCESS) {
      throw std::runtime_error("LibRaw open_buffer failed: " + std::string(libraw_strerror(ret)));
    }
  }

  void ensureUnpacked() {
    if (unpacked_) return;
    const int ret = processor_.unpack();
    if (ret != LIBRAW_SUCCESS) {
      throw std::runtime_error("LibRaw unpack failed: " + std::string(libraw_strerror(ret)));
    }
    unpacked_ = true;
  }

  // Full sensor array as stored, including any masked border or tile padding.
  // Row stride is sizes.raw_width; the visible area starts at
  // (top_margin, left_margin) and is sizes.width x sizes.height.
  val getRawImage() {
    ensureUnpacked();
    const uint16_t *raw = processor_.imgdata.rawdata.raw_image;
    if (!raw) {
      throw std::runtime_error("no Bayer raw_image (3-plane or Foveon source?)");
    }
    const libraw_image_sizes_t &s = processor_.imgdata.sizes;
    const size_t count = static_cast<size_t>(s.raw_width) * s.raw_height;

    val result = val::object();
    result.set("width", s.raw_width);
    result.set("height", s.raw_height);
    result.set("data", val(emscripten::typed_memory_view(count, raw)).call<val>("slice"));
    return result;
  }

  val metadata() {
    const libraw_image_sizes_t &s = processor_.imgdata.sizes;
    const libraw_iparams_t &id = processor_.imgdata.idata;

    val meta = val::object();
    meta.set("camera_make", std::string(id.make));
    meta.set("camera_model", std::string(id.model));
    meta.set("normalized_make", std::string(id.normalized_make));
    meta.set("normalized_model", std::string(id.normalized_model));
    meta.set("software", std::string(id.software));

    val sizes = val::object();
    sizes.set("raw_width", s.raw_width);
    sizes.set("raw_height", s.raw_height);
    sizes.set("width", s.width);
    sizes.set("height", s.height);
    sizes.set("iwidth", s.iwidth);
    sizes.set("iheight", s.iheight);
    sizes.set("top_margin", s.top_margin);
    sizes.set("left_margin", s.left_margin);
    sizes.set("raw_pitch", s.raw_pitch);
    sizes.set("flip", s.flip);
    meta.set("sizes", sizes);

    // XYZ(D65) -> camera native, same direction as a DNG ColorMatrix. Needed to
    // transfer pixels from one camera's spectral response to another's; without
    // it a vendor RAW has no source matrix to invert.
    {
      const libraw_colordata_t &c = processor_.imgdata.color;
      val camXyz = val::array();
      for (int row = 0; row < 4; row += 1) {
        val line = val::array();
        for (int col = 0; col < 3; col += 1) line.set(col, c.cam_xyz[row][col]);
        camXyz.set(row, line);
      }
      meta.set("cam_xyz", camXyz);
      meta.set("cam_mul", makeArray(c.cam_mul, 4));
      meta.set("pre_mul", makeArray(c.pre_mul, 4));
    }

    val idata = val::object();
    idata.set("filters", id.filters);
    idata.set("cdesc", std::string(id.cdesc));
    idata.set("colors", id.colors);
    idata.set("is_foveon", static_cast<unsigned>(id.is_foveon));
    idata.set("raw_count", id.raw_count);
    idata.set("dng_version", id.dng_version);
    {
      val xtrans = val::array();
      for (int r = 0; r < 6; r += 1) {
        val row = val::array();
        for (int c = 0; c < 6; c += 1) row.set(c, id.xtrans[r][c]);
        xtrans.set(r, row);
      }
      idata.set("xtrans", xtrans);
    }
    meta.set("idata", idata);

    // CFA phase of the visible area's top-left 2x2, in DNG CFAPattern values.
    // LibRaw's COLOR(row, col) is indexed from the visible origin, so this is
    // exactly what a consumer gets after cropping to (left_margin, top_margin).
    meta.set("cfa", cfaObject());

    meta.set("levels", levelsObject());
    return meta;
  }

  val getBlackLevels() { return levelsObject(); }

#ifdef JORAW_WITH_RENDER
  // Demosaics and renders to RGB. Built only into the研究 binary: the wrapper
  // that ships never calls dcraw_process(), and linking it in would drag the
  // whole postprocessing path into the wasm for no reason. Used to judge what a
  // real demosaic does with pixels that have been colour-transformed in the
  // mosaic domain.
  val renderRGB(int quality, int outputBps) {
    ensureUnpacked();
    auto &params = processor_.imgdata.params;
    params.user_qual = quality;   // 0 linear, 1 VNG, 2 PPG, 3 AHD, 11 DHT, 12 AAHD
    params.output_bps = outputBps;
    params.output_color = 1;      // sRGB
    params.no_auto_bright = 1;
    params.use_camera_wb = 1;
    params.use_auto_wb = 0;
    params.gamm[0] = 1.0;         // linear out; tone curves would hide artefacts
    params.gamm[1] = 1.0;

    const int ret = processor_.dcraw_process();
    if (ret != LIBRAW_SUCCESS) {
      throw std::runtime_error("dcraw_process failed: " + std::string(libraw_strerror(ret)));
    }
    int error = 0;
    libraw_processed_image_t *image = processor_.dcraw_make_mem_image(&error);
    if (!image) throw std::runtime_error("dcraw_make_mem_image failed");

    val result = val::object();
    result.set("width", image->width);
    result.set("height", image->height);
    result.set("colors", image->colors);
    result.set("bits", image->bits);
    if (image->bits == 16) {
      const size_t count = image->data_size / 2;
      result.set("data", val(emscripten::typed_memory_view(count, reinterpret_cast<const uint16_t *>(image->data))).call<val>("slice"));
    } else {
      result.set("data", val(emscripten::typed_memory_view(static_cast<size_t>(image->data_size), image->data)).call<val>("slice"));
    }
    LibRaw::dcraw_clear_mem(image);
    return result;
  }
#endif

 private:
  val cfaObject() {
    val cfa = val::object();
    const libraw_iparams_t &id = processor_.imgdata.idata;
    if (id.filters == 0 || id.filters == 9 || id.colors != 3) {
      // 0 = full-colour / 3-plane, 9 = X-Trans. Neither fits a Bayer shell.
      cfa.set("bayer", false);
      cfa.set("reason", std::string(id.filters == 9 ? "x-trans" : "not a 3-colour bayer mosaic"));
      return cfa;
    }
    val indices = val::array();
    val dng = val::array();
    std::string hex;
    bool ok = true;
    for (int r = 0; r < 2; r += 1) {
      for (int c = 0; c < 2; c += 1) {
        const int index = processor_.COLOR(r, c);
        indices.set(r * 2 + c, index);
        const char letter = id.cdesc[index & 3];
        const int value = dngColorFromLetter(letter);
        if (value < 0) ok = false;
        dng.set(r * 2 + c, value);
        const char digits[] = "0123456789abcdef";
        hex.push_back('0');
        hex.push_back(digits[value < 0 ? 15 : value]);
      }
    }
    cfa.set("bayer", ok);
    cfa.set("libraw_indices", indices);
    cfa.set("dng_values", dng);
    cfa.set("dng_pattern_hex", hex);
    return cfa;
  }

  // Per-CFA-position black level, resolved the way LibRaw's own consumers do:
  // scalar black + per-channel cblack + the optional cblack[4]xcblack[5] block.
  val levelsObject() {
    const libraw_colordata_t &c = processor_.imgdata.color;
    val levels = val::object();
    levels.set("black", c.black);
    levels.set("maximum", c.maximum);
    levels.set("cblack", makeArray(c.cblack, 4));
    levels.set("cblack_block_height", c.cblack[4]);
    levels.set("cblack_block_width", c.cblack[5]);
    levels.set("linear_max", makeArray(c.linear_max, 4));
    levels.set("data_maximum", c.data_maximum);

    val dng = val::object();
    dng.set("dng_black", c.dng_levels.dng_black);
    dng.set("dng_cblack", makeArray(c.dng_levels.dng_cblack, 4));
    dng.set("dng_whitelevel", makeArray(c.dng_levels.dng_whitelevel, 4));
    dng.set("default_crop", makeArray(c.dng_levels.default_crop, 4));
    levels.set("dng_levels", dng);

    // Effective black for the visible top-left 2x2, matching the CFA order in
    // metadata().cfa. Includes the repeating block term when present.
    val effective = val::array();
    const unsigned blockH = c.cblack[4];
    const unsigned blockW = c.cblack[5];
    for (int r = 0; r < 2; r += 1) {
      for (int col = 0; col < 2; col += 1) {
        const int index = processor_.COLOR(r, col);
        unsigned value = c.black + c.cblack[index & 3];
        if (blockH > 0 && blockW > 0) {
          value += c.cblack[6 + (r % blockH) * blockW + (col % blockW)];
        }
        effective.set(r * 2 + col, value);
      }
    }
    levels.set("effective_black_2x2", effective);

    unsigned white = c.maximum;
    for (int index = 0; index < 4; index += 1) {
      if (c.dng_levels.dng_whitelevel[index] > 0) {
        white = c.dng_levels.dng_whitelevel[index];
        break;
      }
    }
    levels.set("effective_white", white);
    return levels;
  }

  LibRaw processor_;
  std::vector<uint8_t> buffer_;
  bool unpacked_ = false;
};

std::string librawVersion() { return std::string(LibRaw::version()); }

EMSCRIPTEN_BINDINGS(joraw) {
  emscripten::function("librawVersion", &librawVersion);
  emscripten::class_<RawCodec>("LibRaw")
      .constructor<>()
      .function("open", &RawCodec::open)
      .function("metadata", &RawCodec::metadata)
      .function("getRawImage", &RawCodec::getRawImage)
#ifdef JORAW_WITH_RENDER
      .function("renderRGB", &RawCodec::renderRGB)
#endif
      .function("getBlackLevels", &RawCodec::getBlackLevels);
}
