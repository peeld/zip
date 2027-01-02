// Saves .exr files again as PIZ (or DWAA, DWAB), with OpenEXR's own library (3.x): how the
// files here were made. Parts, tiles (the full size only), windows and
// channels are kept as they are.
//
//   topiz [-dwaa | -dwab] in.exr out.exr [in.exr out.exr …]
#include <OpenEXR/ImfChannelList.h>
#include <OpenEXR/ImfFrameBuffer.h>
#include <OpenEXR/ImfHeader.h>
#include <OpenEXR/ImfInputPart.h>
#include <OpenEXR/ImfMultiPartInputFile.h>
#include <OpenEXR/ImfMultiPartOutputFile.h>
#include <OpenEXR/ImfOutputPart.h>
#include <OpenEXR/ImfPartType.h>
#include <OpenEXR/ImfTileDescription.h>
#include <OpenEXR/ImfTiledInputPart.h>
#include <OpenEXR/ImfTiledOutputPart.h>
#include <list>
#include <string>
#include <vector>

using namespace OPENEXR_IMF_NAMESPACE;

static void convert(const char* from, const char* to, Compression how) {
  MultiPartInputFile in(from);
  std::vector<Header> headers;
  for (int p = 0; p < in.parts(); p++) {
    Header h = in.header(p);
    h.compression() = how;
    if (how != PIZ_COMPRESSION) h.dwaCompressionLevel() = 5; // little is lost: it's compared with what went in
    h.erase("chunkCount");
    if (!h.hasType()) h.setType(h.hasTileDescription() ? TILEDIMAGE : SCANLINEIMAGE);
    if (h.hasTileDescription()) {
      const TileDescription t = h.tileDescription();
      h.setTileDescription(TileDescription(t.xSize, t.ySize, ONE_LEVEL));
    }
    headers.push_back(h);
  }
  MultiPartOutputFile out(to, headers.data(), in.parts());
  for (int p = 0; p < in.parts(); p++) {
    const auto box = headers[p].dataWindow();
    const size_t w = box.max.x - box.min.x + 1, h = box.max.y - box.min.y + 1;
    std::list<std::vector<char>> pixels;
    FrameBuffer fb;
    for (auto c = headers[p].channels().begin(); c != headers[p].channels().end(); ++c) {
      const Channel& ch = c.channel();
      const size_t size = ch.type == HALF ? 2 : 4, across = w / ch.xSampling + 1;
      pixels.emplace_back(size * across * (h / ch.ySampling + 1));
      fb.insert(c.name(), Slice::Make(ch.type, pixels.back().data(), box, size, size * across, ch.xSampling, ch.ySampling));
    }
    if (headers[p].hasTileDescription()) {
      TiledInputPart i(in, p);
      TiledOutputPart o(out, p);
      i.setFrameBuffer(fb);
      o.setFrameBuffer(fb);
      i.readTiles(0, i.numXTiles() - 1, 0, i.numYTiles() - 1);
      o.writeTiles(0, o.numXTiles() - 1, 0, o.numYTiles() - 1);
    } else {
      InputPart i(in, p);
      OutputPart o(out, p);
      i.setFrameBuffer(fb);
      o.setFrameBuffer(fb);
      i.readPixels(box.min.y, box.max.y);
      o.writePixels(h);
    }
  }
}

int main(int n, char** v) {
  const std::string how = n > 1 ? v[1] : "";
  const bool dwa = how == "-dwaa" || how == "-dwab";
  for (int k = dwa ? 2 : 1; k + 1 < n; k += 2) convert(v[k], v[k + 1], !dwa ? PIZ_COMPRESSION : how == "-dwaa" ? DWAA_COMPRESSION : DWAB_COMPRESSION);
}
