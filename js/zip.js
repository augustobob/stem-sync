/* Stem Sync · importar .zip (Stems/Artista/Álbum/Faixa/vocal.wav ...)
   Lê o índice (diretório central) do zip direto do File, sem carregar o zip inteiro na memória:
   - entrada guardada (método 0, comum): vira um Blob fatiado do próprio arquivo, sem copiar nada;
   - entrada comprimida (método 8): descompacta em pedaços com o Inflate da fflate (MIT, em lib/fflate), uma entrada por vez.
   Suporta zip64. Não suporta zip com senha. */
(function () {
  const AUDIO_EXTS = [".wav", ".flac", ".mp3", ".ogg", ".m4a", ".aac", ".aif", ".aiff", ".opus", ".caf"];
  const MIME = { wav: "audio/wav", flac: "audio/flac", mp3: "audio/mpeg", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", aif: "audio/aiff", aiff: "audio/aiff", opus: "audio/ogg", caf: "audio/x-caf" };
  const CHUNK = 1024 * 1024;

  function isZip(f) {
    const n = String((f && f.name) || "").toLowerCase();
    const t = String((f && f.type) || "").toLowerCase();
    return n.slice(-4) === ".zip" || t === "application/zip" || t === "application/x-zip-compressed" || t === "application/x-zip";
  }
  function extOf(name) {
    const i = name.lastIndexOf(".");
    return i < 0 ? "" : name.slice(i).toLowerCase();
  }
  async function readBytes(blob, start, end) {
    return new Uint8Array(await blob.slice(start, end).arrayBuffer());
  }
  function u64(dv, o) { return dv.getUint32(o, true) + dv.getUint32(o + 4, true) * 4294967296; }

  function decodeName(bytes, utf8) {
    let s = "";
    if (utf8 || bytes.every((b) => b < 128)) {
      try { s = new TextDecoder("utf-8").decode(bytes); } catch (e) { s = ""; }
    } else {
      try { s = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch (e) { for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]); }
    }
    return (s.normalize ? s.normalize("NFC") : s).split("\\").join("/");
  }

  // lê o diretório central: devolve [{name, method, flags, csize, usize, offset}]
  async function readIndex(file) {
    const size = file.size;
    if (size < 22) throw new Error("não parece um .zip (arquivo muito pequeno)");
    const tailLen = Math.min(size, 65557 + 22);
    const tail = await readBytes(file, size - tailLen, size);
    let e = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 5 && tail[i + 3] === 6) { e = i; break; }
    }
    if (e < 0) throw new Error("não parece um .zip válido (sem índice no final)");
    const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    let count = dv.getUint16(e + 10, true);
    let cdSize = dv.getUint32(e + 12, true);
    let cdOff = dv.getUint32(e + 16, true);
    if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
      // zip64: localizador logo antes do fim
      const locPos = e - 20;
      if (locPos < 0 || dv.getUint32(locPos, true) !== 0x07064b50) throw new Error("zip64 inválido");
      const eocd64Off = u64(dv, locPos + 8);
      const h = await readBytes(file, eocd64Off, eocd64Off + 56);
      const d6 = new DataView(h.buffer, h.byteOffset, h.byteLength);
      if (d6.getUint32(0, true) !== 0x06064b50) throw new Error("zip64 inválido");
      count = u64(d6, 32);
      cdSize = u64(d6, 40);
      cdOff = u64(d6, 48);
    }
    if (cdOff + cdSize > size) throw new Error("zip incompleto ou corrompido (o download pode ter parado no meio)");
    const cd = await readBytes(file, cdOff, cdOff + cdSize);
    const cv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
    const out = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cv.getUint32(p, true) !== 0x02014b50) break;
      const flags = cv.getUint16(p + 8, true);
      const method = cv.getUint16(p + 10, true);
      let csize = cv.getUint32(p + 20, true);
      let usize = cv.getUint32(p + 24, true);
      const nlen = cv.getUint16(p + 28, true);
      const xlen = cv.getUint16(p + 30, true);
      const clen = cv.getUint16(p + 32, true);
      let offset = cv.getUint32(p + 42, true);
      const name = decodeName(cd.subarray(p + 46, p + 46 + nlen), (flags & 0x800) !== 0);
      if (usize === 0xffffffff || csize === 0xffffffff || offset === 0xffffffff) {
        let q = p + 46 + nlen;
        const xend = q + xlen;
        while (q + 4 <= xend) {
          const id = cv.getUint16(q, true), len = cv.getUint16(q + 2, true);
          if (id === 1) {
            let r = q + 4;
            if (usize === 0xffffffff) { usize = u64(cv, r); r += 8; }
            if (csize === 0xffffffff) { csize = u64(cv, r); r += 8; }
            if (offset === 0xffffffff) { offset = u64(cv, r); r += 8; }
            break;
          }
          q += 4 + len;
        }
      }
      out.push({ name, flags, method, csize, usize, offset });
      p += 46 + nlen + xlen + clen;
    }
    return out;
  }

  // entradas de áudio úteis: sem __MACOSX, .DS_Store, arquivos que começam com ponto, pastas e outros tipos
  function audioEntries(all) {
    const res = [];
    for (const en of all) {
      if (!en.name || en.name.slice(-1) === "/") continue;
      const parts = en.name.split("/").filter((x) => x !== "" && x !== ".");
      if (!parts.length) continue;
      if (parts.some((x) => x === "__MACOSX" || x.charAt(0) === ".")) continue;
      const base = parts[parts.length - 1];
      if (AUDIO_EXTS.indexOf(extOf(base)) < 0) continue;
      res.push(Object.assign({ parts: parts, base: base }, en));
    }
    return res;
  }

  // ordem dos cards: vocal, back, guitarra, baixo, bateria, outros, depois o resto em ordem alfabética
  function plain(s) {
    let t = String(s).toLowerCase();
    if (t.normalize) t = t.normalize("NFD").split("").filter((c) => c < "\u0300" || c > "\u036f").join("");
    return t;
  }
  function roleRank(fileName) {
    const dot = fileName.lastIndexOf(".");
    const stem = plain(dot > 0 ? fileName.slice(0, dot) : fileName);
    const tokens = stem.split(/[^a-z0-9]+/).filter(Boolean);
    const has = (list) => tokens.some((t) => list.indexOf(t) >= 0);
    if (has(["back", "backing", "backvocal", "backvocals", "bv", "coro", "backs"])) return 1;
    if (has(["vocal", "vocals", "vocais", "voz", "vox", "lead", "leadvocal", "leadvocals"])) return 0;
    if (has(["guitarra", "guitarras", "guitar", "guitars", "violao"])) return 2;
    if (has(["baixo", "bass", "contrabaixo"])) return 3;
    if (has(["bateria", "drums", "drum", "percussao"])) return 4;
    if (has(["outros", "outro", "other", "others", "resto", "instrumental"])) return 5;
    return 6;
  }
  function sortStems(items) {
    return items.slice().sort((a, b) => {
      const ra = roleRank(a.base), rb = roleRank(b.base);
      if (ra !== rb) return ra - rb;
      return a.base.localeCompare(b.base, "pt-BR", { numeric: true, sensitivity: "base" });
    });
  }

  // agrupa por pasta da faixa. Caminho: [Stems/]Artista/Álbum/Faixa/arquivo
  function groupEntries(entries, zipName) {
    const groups = new Map();
    for (const en of entries) {
      let dirs = en.parts.slice(0, -1);
      dirs = dirs.filter((d, i) => !(d.toLowerCase() === "stems" && i < dirs.length - 1));
      let key = dirs.join("/");
      let g = groups.get(key);
      if (!g) {
        let track = dirs[dirs.length - 1];
        let album = dirs.length >= 3 ? dirs[dirs.length - 2] : "";
        let artist = dirs.length >= 3 ? dirs[dirs.length - 3] : dirs.length === 2 ? dirs[0] : "";
        if (!dirs.length) track = String(zipName || "Zip").replace(/\.zip$/i, "");
        else if (dirs.length === 1 && dirs[0].toLowerCase() === "stems") track = String(zipName || "Zip").replace(/\.zip$/i, "");
        g = { key: key, path: dirs.slice(-3).join("/"), track: track, album: album, artist: artist, items: [] };
        groups.set(key, g);
      }
      g.items.push(en);
    }
    const list = [...groups.values()];
    list.forEach((g) => { g.items = sortStems(g.items); });
    list.sort((a, b) => (a.artist + "\u0001" + a.album + "\u0001" + a.track).localeCompare(b.artist + "\u0001" + b.album + "\u0001" + b.track, "pt-BR", { numeric: true, sensitivity: "base" }));
    return list;
  }

  async function dataStart(file, en) {
    const h = await readBytes(file, en.offset, en.offset + 30);
    const dv = new DataView(h.buffer, h.byteOffset, h.byteLength);
    if (h.length < 30 || dv.getUint32(0, true) !== 0x04034b50) throw new Error("cabeçalho da entrada inválido: " + en.name);
    return en.offset + 30 + dv.getUint16(26, true) + dv.getUint16(28, true);
  }

  // devolve um Blob com o conteúdo da entrada. onBytes(n) avisa o progresso (bytes comprimidos lidos)
  async function extract(file, en, onBytes) {
    if (en.flags & 1) throw new Error("zip com senha não é suportado");
    const type = MIME[extOf(en.base).slice(1)] || "";
    const start = await dataStart(file, en);
    if (en.method === 0) {
      if (onBytes) onBytes(en.csize);
      return file.slice(start, start + en.csize, type);
    }
    if (en.method !== 8) throw new Error("método de compressão " + en.method + " não suportado em " + en.name);
    if (!window.fflate || !window.fflate.Inflate) throw new Error("biblioteca fflate não carregou");
    // a saída vai sendo empacotada em Blobs de ~8 MB (ficam fora do heap do JS), então a memória não cresce com o tamanho da faixa
    const parts = [];
    let pend = [], pendBytes = 0, total = 0;
    let failed = null;
    const flush = () => { if (pend.length) { parts.push(new Blob(pend)); pend = []; pendBytes = 0; } };
    const inf = new window.fflate.Inflate((chunk) => { pend.push(chunk); pendBytes += chunk.length; total += chunk.length; if (pendBytes >= 8388608) flush(); });
    const end = start + en.csize;
    for (let pos = start; pos < end || pos === start; pos += CHUNK) {
      const to = Math.min(end, pos + CHUNK);
      const buf = await readBytes(file, pos, to);
      try { inf.push(buf, to >= end); } catch (e) { failed = e; }
      if (failed) throw new Error("falha ao descompactar " + en.name + " (" + (failed.message || failed) + ")");
      if (onBytes) onBytes(to - pos);
      if (to >= end) break;
    }
    flush();
    if (en.usize && total !== en.usize) throw new Error("tamanho inesperado ao descompactar " + en.name);
    return new Blob(parts, { type: type });
  }

  // duração (s) lida do cabeçalho de WAV ou FLAC; 0 se não der para saber sem decodificar
  async function quickDuration(blob, name) {
    try {
      const b = await readBytes(blob, 0, 65536);
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const tag = (o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);
      if (b.length > 12 && tag(0) === "RIFF" && tag(8) === "WAVE") {
        let p = 12, byteRate = 0;
        while (p + 8 <= b.length) {
          const id = tag(p), len = dv.getUint32(p + 4, true);
          if (id === "fmt ") byteRate = dv.getUint32(p + 16, true);
          if (id === "data") {
            const n = len === 0xffffffff || p + 8 + len > blob.size ? blob.size - (p + 8) : len;
            return byteRate ? n / byteRate : 0;
          }
          p += 8 + len + (len & 1);
        }
      } else if (b.length > 42 && tag(0) === "fLaC") {
        const rate = (b[18] << 12) | (b[19] << 4) | (b[20] >> 4);
        const total = (b[21] & 15) * 4294967296 + dv.getUint32(22, false);
        return rate && total ? total / rate : 0;
      }
    } catch (e) {}
    return 0;
  }

  window.ZipImport = { isZip, readIndex, audioEntries, groupEntries, extract, quickDuration, roleRank, AUDIO_EXTS };
})();
