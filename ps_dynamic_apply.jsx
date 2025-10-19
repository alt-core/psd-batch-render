#target photoshop
#include "json2.js"

// ===== Tunables =====
var FIT_MIN_SIZE_PT   = 10;   // フォント最小pt
var FIT_MAX_SIZE_PT   = null; // null=現在サイズを上限
var FIT_MIN_TRACKING  = -40;  // 最小トラッキング（詰め）
var FIT_TRACKING_STEP = 5;    // トラッキング刻み
var FIT_MIN_HSCALE    = 80;   // 横幅倍率の下限（%）
var FIT_HSCALE_STEP   = 2;    // 横幅倍率の刻み（%）
var FIT_HEIGHT_MARGIN_PX = 0; // 許容誤差px
var FIT_MAX_ITER      = 32;   // 安全上限

// ===== Helpers =====
function readTextFile(path){
  var f = new File(path);
  if(!f.exists) throw Error('No file: ' + f.fsName);
  f.encoding = "UTF-8";
  if(!f.open('r')) throw Error('Cannot open: ' + f.error);
  var s = f.read();
  f.close();
  return s;
}
function savePNG(doc, outFile){
  var o = new PNGSaveOptions(); o.interlaced = false; doc.saveAs(outFile, o, true, Extension.LOWERCASE);
}
function saveJPG(doc, outFile, q){
  var o = new JPEGSaveOptions(); o.quality = q||10; o.embedColorProfile = true; doc.saveAs(outFile, o, true, Extension.LOWERCASE);
}
var gPathRoots = [];

function parseTag(name){
  var m = (""+name).match(/^([a-z]+)\:(.+)$/i);
  return m ? {kind:m[1].toLowerCase(), key:m[2]} : null;
}
function getValue(rec, key){
  if(!rec || !key) return undefined;
  if(rec.values && rec.values.hasOwnProperty(key)) return rec.values[key];
  return undefined;
}
function toBool(val){
  if(typeof val === 'boolean') return val;
  if(val === null || typeof val === 'undefined') return false;
  var s = (''+val).trim().toLowerCase();
  if(s === '') return false;
  if(s === '1' || s === 'true' || s === 'yes' || s === 'on' || s === 'y') return true;
  if(s === '0' || s === 'false' || s === 'no' || s === 'off' || s === 'n') return false;
  return false;
}
function isAbsolutePath(p){
  if(!p) return false;
  if(p.indexOf('/') === 0) return true; // mac / unix
  // TODO: windows abs path
  return false;
}
function addPathRoot(p){
  if(!p) return;
  var folder = new Folder(p);
  gPathRoots.push(folder);
}
function resolveImagePath(val){
  if(val === null || typeof val === 'undefined') return null;
  var raw = (''+val).trim();
  if(raw === '') return null;

  if(raw.indexOf('~/') === 0){
    var home = Folder('~/');
    return home.fsName + '/' + raw.substring(2);
  }
  if(isAbsolutePath(raw)){
    return new File(raw).fsName;
  }
  for(var i=0; i<gPathRoots.length; i++){
    var candidate = new File(gPathRoots[i].fsName + '/' + raw);
    if(candidate.exists) return candidate.fsName;
  }
  if(gPathRoots.length > 0){
    return new File(gPathRoots[0].fsName + '/' + raw).fsName;
  }
  return new File(raw).fsName;
}
function ensureParagraphText(textLayer){
  var ti = textLayer.textItem;
  if(ti.kind !== TextType.PARAGRAPHTEXT){ ti.kind = TextType.PARAGRAPHTEXT; }
  return ti;
}
function replaceSmartObjectContents(newPath){
  var id = stringIDToTypeID("placedLayerReplaceContents");
  var d = new ActionDescriptor();
  d.putPath(charIDToTypeID('null'), new File(newPath));
  executeAction(id, d, DialogModes.NO);
}
function forEachLayer(container, fn){
  var L = container.layers;
  for(var i=0; i<L.length; i++){
    var ly = L[i];
    fn(ly);
    if(ly.typename === 'LayerSet') forEachLayer(ly, fn);
  }
}
function stripExt(fn){
  var m = (""+fn).match(/^(.*)\.[^\.]+$/); return m?m[1]:fn;
}
function detectFormatFromName(name, defaultFmt){
  var fmt = defaultFmt;
  if(name){
    var m = (''+name).match(/\.([^.]+)$/);
    if(m){
      var ext = m[1].toLowerCase();
      if(ext === 'jpg') fmt = 'jpg';
      else if(ext === 'png') fmt = 'png';
    }
  }
  if(fmt !== 'jpg' && fmt !== 'png'){ fmt = 'png'; }
  return fmt;
}
function makeOutputName(name, fmt, index){
  var base = (name && name !== '') ? name : ("row_" + index);
  base = stripExt(base);
  return base + "." + fmt;
}
function scaleDocument(doc, percent){
  if(percent === 100) return;
  var scale = percent / 100.0;
  if(scale <= 0) return;
  try{
    var targetW = doc.width.as('px') * scale;
    var targetH = doc.height.as('px') * scale;
    var resolution = doc.resolution;
    doc.resizeImage(new UnitValue(targetW, 'px'), new UnitValue(targetH, 'px'), resolution, ResampleMethod.BICUBICSHARPER);
  }catch(e){}
}
function px(u){ return (u instanceof UnitValue) ? u.as('px') : u; }
function measureTextHeightPx(doc, ly){
  var b = ly.bounds; return (px(b[3]) - px(b[1]));
}
function normalizeKeyInput(val){
  var s = '' + val;
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/^\s+|\s+$/g, '');
  return s;
}
function normalizeTextContent(val){
  var s = '' + (val === null ? '' : val);
  s = s.replace(/\r\n?/g, '\n');
  s = s.replace(/\n/g, '\r');
  return s;
}

// ===== Fit text: Tracking -> HorizontalScale -> FontSize =====
function fitTextToBox(doc, ly){
  var ti = ly.textItem;

  // “枠”：段落テキストボックスの幅/高さ
  var targetWpx = px(ti.width);
  var targetHpx = px(ti.height);

  // オリジナル値保存
  var origHeight = ti.height;         // UnitValue
  var origSizePt = ti.size.value;     // number
  var origTrack  = ti.tracking || 0;  // number
  var origHScale = (typeof ti.horizontalScale === 'number') ? ti.horizontalScale : 100;

  var maxSizePt = (FIT_MAX_SIZE_PT ? FIT_MAX_SIZE_PT : origSizePt);
  var minSizePt = FIT_MIN_SIZE_PT;

  // 一時的に高さを広げて、正しい全体高さを測れるように
  ti.height = new UnitValue(targetHpx * 5, 'px');

  // 初期状態で様子見
  ti.size = new UnitValue(Math.min(origSizePt, maxSizePt), 'pt');
  ti.tracking = origTrack;
  if (typeof ti.horizontalScale === 'number') ti.horizontalScale = origHScale;

  var h = measureTextHeightPx(doc, ly);
  if (h <= targetHpx - FIT_HEIGHT_MARGIN_PX) { ti.height = origHeight; return; }

  // 1) Tracking 詰め
  var track = origTrack;
  var steps = Math.ceil((track - FIT_MIN_TRACKING) / FIT_TRACKING_STEP);
  for (var s=0; s<steps && s<FIT_MAX_ITER; s++){
    track -= FIT_TRACKING_STEP;
    if (track < FIT_MIN_TRACKING) track = FIT_MIN_TRACKING;
    ti.tracking = track;

    h = measureTextHeightPx(doc, ly);
    if (h <= targetHpx - FIT_HEIGHT_MARGIN_PX) { ti.height = origHeight; return; }
    if (track === FIT_MIN_TRACKING) break;
  }

  // 2) 横幅倍率（Horizontal Scale）を縮める（100% → 80%）
  var hasHScale = (typeof ti.horizontalScale === 'number');
  if (hasHScale){
    var hs = Math.round(origHScale);
    while (hs - FIT_HSCALE_STEP >= FIT_MIN_HSCALE){
      hs -= FIT_HSCALE_STEP;
      ti.horizontalScale = hs; // % 指定（整数）

      h = measureTextHeightPx(doc, ly);
      if (h <= targetHpx - FIT_HEIGHT_MARGIN_PX) { ti.height = origHeight; return; }
    }
    // 下限（FIT_MIN_HSCALE）で最終チェック
    if (hs !== FIT_MIN_HSCALE){
      ti.horizontalScale = FIT_MIN_HSCALE;
      h = measureTextHeightPx(doc, ly);
      if (h <= targetHpx - FIT_HEIGHT_MARGIN_PX) { ti.height = origHeight; return; }
    }
  }

  // 3) フォントサイズ縮小（二分探索で最大化）
  var hi = Math.min(maxSizePt, origSizePt);
  var lo = minSizePt;
  // lo がダメなら諦め（最小でも収まらない）
  ti.size = new UnitValue(lo, 'pt');
  h = measureTextHeightPx(doc, ly);
  if (h > targetHpx - FIT_HEIGHT_MARGIN_PX){
    ti.height = origHeight; // 最小でも入らない→現状のまま
    return;
  }
  var best = lo;
  var iter = 0;
  while (iter++ < FIT_MAX_ITER && (hi - lo) > 0.25){
    var mid = (hi + lo) / 2.0;
    ti.size = new UnitValue(mid, 'pt');
    h = measureTextHeightPx(doc, ly);
    if (h <= targetHpx - FIT_HEIGHT_MARGIN_PX){ best = mid; lo = mid; }
    else { hi = mid; }
  }
  ti.size = new UnitValue(best, 'pt');

  ti.height = origHeight; // 最後に枠高さを戻す
}

// ===== Apply per record =====
function applyRecordToDoc(doc, rec){
  // text / image / toggle
  forEachLayer(doc, function(ly){
    var tag = parseTag(ly.name);
    if(!tag) return;

    if(tag.kind === 'text' && ly.kind === LayerKind.TEXT){
      var val = getValue(rec, tag.key);
      if(typeof val !== 'undefined'){
        var ti = ensureParagraphText(ly);
        ti.contents = normalizeTextContent(val);
        fitTextToBox(doc, ly); // ★ここで自動フィット
      }
    }
    else if(tag.kind === 'image'){
      var val = getValue(rec, tag.key);
      var imgPath = resolveImagePath(val);
      if(imgPath){
        try { doc.activeLayer = ly; replaceSmartObjectContents(imgPath); } catch(e){}
      }
    }
    else if(tag.kind === 'toggle'){
      var toggleVal = getValue(rec, tag.key);
      if(typeof toggleVal !== 'undefined'){
        ly.visible = toBool(toggleVal);
      }
    }
  });

  // switch:<groupKey>
  forEachLayer(doc, function(ly){
    if(ly.typename !== 'LayerSet') return;
    var tag = parseTag(ly.name);
    if(!tag || tag.kind !== 'switch') return;

    var desiredRaw = getValue(rec, tag.key);
    if(typeof desiredRaw === "undefined" || desiredRaw === null) return;
    var desired = normalizeKeyInput(desiredRaw);
    if(desired === "") return;

    var children = ly.layers;
    for(var i=0;i<children.length;i++){
      var c = children[i];
      var ct = parseTag(c.name);
      if(ct && ct.kind === 'case'){
        c.visible = (ct.key === desired);
      }
    }
  });
}

// ===== Main =====
var hostArgs = (typeof arguments !== "undefined") ? arguments : [];
var processedCount = (function(args){
  // args: [0]=rows.json, [1]=template.psd, [2]=outDir, [3]=fmt, [4]=jpgQuality, [5]=baseDir, [6]=scalePercent
  var dataPath = (args.length>0) ? (''+args[0]) : '';
  var templatePath = (args.length>1) ? (''+args[1]) : '';
  var outDirPath = (args.length>2) ? (''+args[2]) : '';
  var fmt = (args.length>3 && args[3]) ? (''+args[3]).toLowerCase() : 'png';
  if(fmt !== 'jpg' && fmt !== 'png') fmt = 'png';
  var jpgQ = (args.length>4 && args[4]) ? parseInt(args[4],10) : 10;
  var baseDirArg = (args.length>5 && args[5]) ? (''+args[5]) : null;
  var scalePercent = (args.length>6 && args[6]) ? parseFloat(args[6]) : 100;
  if(!(scalePercent > 0)) scalePercent = 100;

  var recs = JSON.parse(readTextFile(dataPath));
  var dataFile = new File(dataPath);
  var templateFile = new File(templatePath);

  addPathRoot(baseDirArg);
  if(templateFile && templateFile.parent) addPathRoot(templateFile.parent.fsName);
  if(dataFile && dataFile.parent) addPathRoot(dataFile.parent.fsName);

  var tpl = app.open(templateFile);
  app.displayDialogs = DialogModes.NO;

  for(var i=0;i<recs.length;i++){
    var r = recs[i];
    var doc = tpl.duplicate();

    applyRecordToDoc(doc, r);
    scaleDocument(doc, scalePercent);

    var outDir = new Folder(outDirPath); if(!outDir.exists) outDir.create();
    var recordFmt = detectFormatFromName(r.filename, fmt);
    var outputName = makeOutputName(r.filename, recordFmt, i+1);
    var outFile = new File(outDir.fsName + "/" + outputName);
    if(recordFmt === 'jpg'){ saveJPG(doc, outFile, jpgQ); }
    else { savePNG(doc, outFile); }

    doc.close(SaveOptions.DONOTSAVECHANGES);
  }
  tpl.close(SaveOptions.DONOTSAVECHANGES);

  return recs.length;
})(hostArgs);

processedCount;
