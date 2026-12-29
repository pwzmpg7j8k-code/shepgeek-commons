/* 纯 JS 二维码生成器（字母数字模式 / 纠错 Q / 版本 1-10），无外部依赖。
   双端同源：小程序 utils/qrcode.js（canvas 单码出码）与 cloudfunctions/qrpdf/qrcode.js（批量标牌 PDF）。
   改动时请双向同步，并同步 qr-legacy-277.js；算法参考 QR Code Model 2 规范。
   参数口径（2026-12-17 定标）：与现场老标牌一致 —— 纠错 Q 级、字母数字模式、版本 1（21×21）。
   2026-12-22 统一：277 枚已定稿现场标牌优先取 qr-legacy-277.js 权威矩阵，逐格一致。
   点位编号形如 CD-01-A-403-01，字符集落在字母数字模式内，故走 alnum 通道；
   若未来出现小写字母或中文，自动回退字节模式（纠错等级不变）。
   输出 { size, version, mask, modules }，modules[y][x]=true 表示黑块。 */
(function () {
  // 纠错级别 Q：每块纠错码字数 / 分块数（索引=版本，版本1起）
  var ECC_PER_BLOCK = [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24];
  var NUM_BLOCKS = [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8];
  var FORMAT_BITS = 3; // Q 的格式位
  // 字母数字模式字符集（QR 规范 45 字符）
  var ALNUM_CHARSET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';
  // 277 枚现场实体标牌权威矩阵表（2026-12-11 定稿版，2026-12-22 统一口径）：
  // 已打印标牌、手机单码出码、云端批量 PDF 三者按同一矩阵出图；新编号回退下方算法。
  var LEGACY = require('./qr-legacy-277.js');
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function fromBase64(s) {
    var out = [], acc = 0, bits = 0;
    for (var i = 0; i < s.length; i++) {
      var v = B64.indexOf(s.charAt(i));
      if (v < 0) continue;
      acc = (acc << 6) | v; bits += 6;
      if (bits >= 8) { bits -= 8; out.push((acc >>> bits) & 0xFF); }
    }
    return out;
  }
  function readMask(m) {
    // 格式信息副本：bit14..0 依次位于第 8 行 x=0..5,7,8 与第 8 列 y=7,5,4,3,2,1,0
    var coords = [[0,8],[1,8],[2,8],[3,8],[4,8],[5,8],[7,8],[8,8],[8,7],[8,5],[8,4],[8,3],[8,2],[8,1],[8,0]];
    var v = 0;
    for (var i = 0; i < 15; i++) v = (v << 1) | (m[coords[i][1]][coords[i][0]] ? 1 : 0);
    return ((v ^ 0x5412) >> 10) & 7;
  }
  function fromLegacy(b64) {
    var bytes = fromBase64(b64), m = [];
    for (var y = 0; y < 21; y++) {
      var row = [];
      for (var x = 0; x < 21; x++) {
        var p = y * 21 + x;
        row.push(((bytes[p >>> 3] >>> (7 - (p & 7))) & 1) != 0);
      }
      m.push(row);
    }
    return { size: 21, version: 1, mask: readMask(m), modules: m, source: 'legacy-277' };
  }

  function gfMul(x, y) {
    var z = 0;
    for (var i = 7; i >= 0; i--) {
      z = (z << 1) ^ ((z >>> 7) * 0x11D);
      z ^= ((y >>> i) & 1) * x;
    }
    return z & 0xFF;
  }
  function rsDivisor(degree) {
    var r = [];
    for (var i = 0; i < degree - 1; i++) r.push(0);
    r.push(1);
    var root = 1;
    for (var i = 0; i < degree; i++) {
      for (var j = 0; j < r.length; j++) {
        r[j] = gfMul(r[j], root);
        if (j + 1 < r.length) r[j] ^= r[j + 1];
      }
      root = gfMul(root, 2);
    }
    return r;
  }
  function rsRemainder(data, divisor) {
    var result = [];
    for (var i = 0; i < divisor.length; i++) result.push(0);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ result.shift();
      result.push(0);
      for (var j = 0; j < divisor.length; j++) result[j] ^= gfMul(divisor[j], factor);
    }
    return result;
  }
  function getBit(x, i) { return ((x >>> i) & 1) != 0; }
  function rawModules(ver) {
    var result = (16 * ver + 128) * ver + 64;
    if (ver >= 2) {
      var n = Math.floor(ver / 7) + 2;
      result -= (25 * n - 10) * n - 55;
      if (ver >= 7) result -= 36;
    }
    return result;
  }
  function alignPositions(ver) {
    if (ver == 1) return [];
    var n = Math.floor(ver / 7) + 2;
    var step = Math.ceil((ver * 4 + n * 2 + 1) / (n * 2 - 2)) * 2;
    var result = [6];
    for (var pos = ver * 4 + 10; result.length < n; pos -= step) result.splice(1, 0, pos);
    return result;
  }

  function QrMatrix(ver) {
    this.version = ver;
    this.size = ver * 4 + 17;
    this.modules = [];
    this.isfunction = [];
    for (var y = 0; y < this.size; y++) {
      this.modules.push(new Array(this.size).fill(false));
      this.isfunction.push(new Array(this.size).fill(false));
    }
  }
  QrMatrix.prototype.setFunction = function (x, y, dark) {
    if (x >= 0 && x < this.size && y >= 0 && y < this.size) {
      this.modules[y][x] = dark;
      this.isfunction[y][x] = true;
    }
  };
  QrMatrix.prototype.drawFinder = function (x, y) {
    for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
      var dist = Math.max(Math.abs(dx), Math.abs(dy));
      this.setFunction(x + dx, y + dy, dist != 2 && dist != 4);
    }
  };
  QrMatrix.prototype.drawAlign = function (x, y) {
    for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) {
      this.setFunction(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) != 1);
    }
  };
  QrMatrix.prototype.drawFormat = function (mask) {
    var size = this.size;
    var data = (FORMAT_BITS << 3) | mask;
    var rem = data;
    for (var i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    var bits = ((data << 10) | rem) ^ 0x5412;
    for (var i = 0; i <= 5; i++) this.setFunction(8, i, getBit(bits, i));
    this.setFunction(8, 7, getBit(bits, 6));
    this.setFunction(8, 8, getBit(bits, 7));
    this.setFunction(7, 8, getBit(bits, 8));
    for (var i = 9; i < 15; i++) this.setFunction(14 - i, 8, getBit(bits, i));
    for (var i = 0; i < 8; i++) this.setFunction(size - 1 - i, 8, getBit(bits, i));
    for (var i = 8; i < 15; i++) this.setFunction(8, size - 15 + i, getBit(bits, i));
    this.setFunction(8, size - 8, true);
  };
  QrMatrix.prototype.drawVersion = function () {
    var ver = this.version, size = this.size;
    var rem = ver;
    for (var i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
    var bits = (ver << 12) | rem;
    for (var i = 0; i < 18; i++) {
      var a = size - 11 + i % 3, b = Math.floor(i / 3);
      this.setFunction(a, b, getBit(bits, i));
      this.setFunction(b, a, getBit(bits, i));
    }
  };
  QrMatrix.prototype.drawPatterns = function () {
    var size = this.size;
    for (var i = 0; i < size; i++) {
      this.setFunction(6, i, i % 2 == 0);
      this.setFunction(i, 6, i % 2 == 0);
    }
    this.drawFinder(3, 3);
    this.drawFinder(size - 4, 3);
    this.drawFinder(3, size - 4);
    var pos = alignPositions(this.version), n = pos.length;
    for (var i = 0; i < n; i++) for (var j = 0; j < n; j++) {
      if (!((i == 0 && j == 0) || (i == 0 && j == n - 1) || (i == n - 1 && j == 0))) {
        this.drawAlign(pos[i], pos[j]);
      }
    }
    this.drawFormat(0);
    if (this.version >= 7) this.drawVersion();
  };
  QrMatrix.prototype.drawCodewords = function (data) {
    var size = this.size, i = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right == 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j;
          var upward = ((right + 1) & 2) == 0;
          var y = upward ? size - 1 - vert : vert;
          if (!this.isfunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7));
            i++;
          }
        }
      }
    }
  };
  function maskAt(mask, x, y) {
    switch (mask) {
      case 0: return (x + y) % 2 == 0;
      case 1: return y % 2 == 0;
      case 2: return x % 3 == 0;
      case 3: return (x + y) % 3 == 0;
      case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 == 0;
      case 5: return (x * y) % 2 + (x * y) % 3 == 0;
      case 6: return ((x * y) % 2 + (x * y) % 3) % 2 == 0;
      case 7: return ((x + y) % 2 + (x * y) % 3) % 2 == 0;
    }
    return false;
  }
  QrMatrix.prototype.applyMask = function (mask) {
    var m = this.modules;
    for (var y = 0; y < this.size; y++) for (var x = 0; x < this.size; x++) {
      if (!this.isfunction[y][x] && maskAt(mask, x, y)) m[y][x] = !m[y][x];
    }
  };
  // QR 标准罚分 4 条规则（N1 同色连续 / N2 2x2 / N3 1:1:3:1:1 / N4 黑白比例）
  function runPenalty(n) { return n >= 5 ? 3 + (n - 5) : 0; }
  QrMatrix.prototype.penalty = function () {
    var size = this.size, score = 0, m = this.modules, y, x, i;
    // N1：行/列同色连续 5 格以上
    for (y = 0; y < size; y++) {
      var c = m[y][0], len = 1;
      for (x = 1; x < size; x++) {
        if (m[y][x] == c) len++;
        else { score += runPenalty(len); c = m[y][x]; len = 1; }
      }
      score += runPenalty(len);
    }
    for (x = 0; x < size; x++) {
      var c2 = m[0][x], len2 = 1;
      for (y = 1; y < size; y++) {
        if (m[y][x] == c2) len2++;
        else { score += runPenalty(len2); c2 = m[y][x]; len2 = 1; }
      }
      score += runPenalty(len2);
    }
    // N2：2×2 同色块
    for (y = 0; y < size - 1; y++) for (x = 0; x < size - 1; x++) {
      var cc = m[y][x];
      if (cc == m[y][x + 1] && cc == m[y + 1][x] && cc == m[y + 1][x + 1]) score += 3;
    }
    // N3：1:1:3:1:1 图案（前后需 4 格浅色）
    var pat = [true, false, true, true, true, false, true], cnt = 0;
    for (y = 0; y < size; y++) for (x = 0; x + 7 <= size; x++) {
      var ok = true;
      for (i = 0; i < 7; i++) if (m[y][x + i] != pat[i]) { ok = false; break; }
      if (!ok) continue;
      var before = true, after = true;
      for (i = 1; i <= 4; i++) { if (x - i < 0 || m[y][x - i]) { before = false; break; } }
      for (i = 1; i <= 4; i++) { if (x + 6 + i >= size || m[y][x + 6 + i]) { after = false; break; } }
      if (before || after) cnt++;
    }
    for (x = 0; x < size; x++) for (y = 0; y + 7 <= size; y++) {
      var ok2 = true;
      for (i = 0; i < 7; i++) if (m[y + i][x] != pat[i]) { ok2 = false; break; }
      if (!ok2) continue;
      var b2 = true, a2 = true;
      for (i = 1; i <= 4; i++) { if (y - i < 0 || m[y - i][x]) { b2 = false; break; } }
      for (i = 1; i <= 4; i++) { if (y + 6 + i >= size || m[y + 6 + i][x]) { a2 = false; break; } }
      if (b2 || a2) cnt++;
    }
    score += 40 * cnt;
    // N4：深色模块占比偏离 50%
    var dark = 0;
    for (y = 0; y < size; y++) for (x = 0; x < size; x++) if (m[y][x]) dark++;
    var total = size * size;
    var k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
    if (k > 0) score += k * 10;
    return score;
  };

  function appendBits(bits, val, len) { for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); }
  function dataCapOf(ver) {
    return Math.floor(rawModules(ver) / 8) - ECC_PER_BLOCK[ver] * NUM_BLOCKS[ver];
  }

  // 字母数字模式：模式指示 4bit + 字符数 9/16bit + 每 2 字符 11bit（落单 6bit）
  function encodeAlnum(text) {
    var ver, i;
    for (ver = 1; ver <= 10; ver++) {
      var lenBits = ver <= 9 ? 9 : 16;
      var need = 4 + lenBits + Math.ceil(text.length / 2) * 11;
      if (text.length % 2 === 1) need -= 5; // 末尾落单字符只占 6 位
      if (need <= dataCapOf(ver) * 8) break;
    }
    if (ver > 10) throw new Error('QR_PAYLOAD_TOO_LONG');
    var bits = [];
    appendBits(bits, 2, 4); // 字母数字模式
    appendBits(bits, text.length, ver <= 9 ? 9 : 16);
    for (i = 0; i + 1 < text.length; i += 2) {
      appendBits(bits, ALNUM_CHARSET.indexOf(text.charAt(i)) * 45 + ALNUM_CHARSET.indexOf(text.charAt(i + 1)), 11);
    }
    if (text.length % 2 === 1) appendBits(bits, ALNUM_CHARSET.indexOf(text.charAt(text.length - 1)), 6);
    for (i = 0; i < 4 && bits.length < dataCapOf(ver) * 8; i++) bits.push(0);
    return { ver: ver, data: assemble(bits, ver, dataCapOf(ver)) };
  }

  function encodeBytes(bytes) {
    var ver, i;
    for (ver = 1; ver <= 10; ver++) {
      var lenBits = ver <= 9 ? 8 : 16;
      if (4 + lenBits + bytes.length * 8 <= dataCapOf(ver) * 8) break;
    }
    if (ver > 10) throw new Error('QR_PAYLOAD_TOO_LONG');
    var bits = [];
    appendBits(bits, 4, 4); // 字节模式
    appendBits(bits, bytes.length, ver <= 9 ? 8 : 16);
    for (i = 0; i < bytes.length; i++) appendBits(bits, bytes[i], 8);
    for (i = 0; i < 4 && bits.length < dataCapOf(ver) * 8; i++) bits.push(0);
    return { ver: ver, data: assemble(bits, ver, dataCapOf(ver)) };
  }

  // 字节码字装配：补位 + 0xEC/0xFD 交替填充 + 分块 + RS 纠错 + 交织
  function assemble(bits, ver, dataCap) {
    var i;
    while (bits.length % 8 != 0) bits.push(0);
    var data = [];
    for (i = 0; i < bits.length; i += 8) {
      var b = 0;
      for (var j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
      data.push(b);
    }
    var pad = 0xEC;
    while (data.length < dataCap) { data.push(pad); pad ^= 0xFD; }
    var blockEcc = ECC_PER_BLOCK[ver], blocks = NUM_BLOCKS[ver];
    var raw = Math.floor(rawModules(ver) / 8);
    var div = rsDivisor(blockEcc);
    var shortBlocks = blocks - raw % blocks;
    var shortLen = Math.floor(raw / blocks) - blockEcc;
    var longLen = shortLen + 1;
    var blockData = [], ecc = [], k = 0;
    for (var bi = 0; bi < blocks; bi++) {
      var len = bi < shortBlocks ? shortLen : longLen;
      var d = data.slice(k, k + len);
      k += len;
      blockData.push(d);
      ecc.push(rsRemainder(d, div));
    }
    var out = [];
    for (i = 0; i < longLen; i++) for (bi = 0; bi < blocks; bi++) {
      if (i < blockData[bi].length) out.push(blockData[bi][i]);
    }
    for (i = 0; i < blockEcc; i++) for (bi = 0; bi < blocks; bi++) {
      out.push(ecc[bi][i]);
    }
    return out;
  }

  function alnumEncodable(text) {
    for (var i = 0; i < text.length; i++) {
      if (ALNUM_CHARSET.indexOf(text.charAt(i)) < 0) return false;
    }
    return true;
  }

  function generate(text) {
    var raw = String(text == null ? '' : text).trim();
    if (Object.prototype.hasOwnProperty.call(LEGACY, raw)) return fromLegacy(LEGACY[raw]);
    var enc;
    if (alnumEncodable(raw)) {
      enc = encodeAlnum(raw);
    } else {
      // 含小写字母/中文等非 alnum 字符 → 回退字节模式
      var s = unescape(encodeURIComponent(raw));
      var bytes = [];
      for (var i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i) & 0xFF);
      enc = encodeBytes(bytes);
    }
    var qr = new QrMatrix(enc.ver);
    qr.drawPatterns();
    qr.drawCodewords(enc.data);
    var best = 0, bestScore = Infinity;
    for (var mask = 0; mask < 8; mask++) {
      qr.applyMask(mask);
      qr.drawFormat(mask);
      var sc = qr.penalty();
      if (sc < bestScore) { bestScore = sc; best = mask; }
      qr.applyMask(mask);
    }
    qr.applyMask(best);
    qr.drawFormat(best);
    return { size: qr.size, version: enc.ver, mask: best, modules: qr.modules };
  }

  module.exports = { generate: generate };
})();
