// Pointing a comment at part of an artifact: a selected passage, or a box dragged over a web
// page or an image. What was selected is kept in the comment's "about" text; a box adds a short
// tag with its place ("[area x,y,w,h]", in percent of the page or image), so no extra storage
// is needed and the text stays readable for people and for the agent it is sent to.

export interface Area { x: number; y: number; w: number; h: number }   // fractions (0..1) of the page or image

const AREA_TAG = /\s*\[area (\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)\]\s*$/;
const pct = (n: number) => String(Math.round(Math.max(0, Math.min(1, n)) * 1000) / 10);

/** The "about" text for a box: the text found inside it (may be empty), then the tag. */
export function aboutArea(area: Area, text = ''): string {
  return `${text.replace(/\s+/g, ' ').trim().slice(0, 440)} [area ${pct(area.x)},${pct(area.y)},${pct(area.w)},${pct(area.h)}]`.trim();
}

/** Split an "about" text into its words and the box it points at, if any. */
export function parseAbout(about: string | null | undefined): { text: string; area: Area | null } {
  const raw = about ?? '';
  const match = AREA_TAG.exec(raw);
  if (!match) return { text: raw.trim(), area: null };
  const [x, y, w, h] = match.slice(1, 5).map((n) => Math.round(Number(n) * 10) / 1000);
  return { text: raw.slice(0, match.index).trim(), area: { x, y, w, h } };
}

/** The same in words, for the request sent to an agent (it can't see the box). */
export function describeAbout(about: string | null | undefined): string {
  const { text, area } = parseAbout(about);
  if (!area) return text;
  const where = `an area ${pct(area.x)}% from the left and ${pct(area.y)}% from the top, ${pct(area.w)}% wide and ${pct(area.h)}% tall`;
  return text ? `${text} (${where})` : where;
}

/** A Range over the first place `quote` appears in `root`'s text, ignoring differences in spacing. */
export function findTextRange(root: Node, quote: string): Range | null {
  const wanted = quote.replace(/\s+/g, ' ').trim();
  if (!wanted) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const nodes: { node: Text; start: number }[] = [];
  let all = '';
  for (let n = walker.nextNode(); n; n = walker.nextNode()) { nodes.push({ node: n as Text, start: all.length }); all += (n as Text).data; }
  // Map each character of the spacing-normalized text back to its place in the real text.
  const map: number[] = [];
  let flat = '';
  for (let i = 0; i < all.length; i++) {
    const space = /\s/.test(all[i]);
    if (space && (flat.endsWith(' ') || !flat)) continue;
    flat += space ? ' ' : all[i];
    map.push(i);
  }
  const at = flat.indexOf(wanted.slice(0, 200));
  if (at < 0) return null;
  const from = map[at], to = map[Math.min(at + Math.min(wanted.length, 200), map.length) - 1] + 1;
  const place = (offset: number) => {
    const hit = [...nodes].reverse().find((entry) => entry.start <= offset) ?? nodes[0];
    return { node: hit.node, offset: Math.min(offset - hit.start, hit.node.data.length) };
  };
  const a = place(from), b = place(to);
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset);
  return range;
}

/** Messages between the jam page and the helper inside a web page artifact's frame. */
export type AnnotatorMessage =
  | { oaAnnotate: true; type: 'ready' }
  | { oaAnnotate: true; type: 'selection'; text: string }
  | { oaAnnotate: true; type: 'area'; x: number; y: number; w: number; h: number; text: string }
  | { oaAnnotate: true; type: 'area-cancelled' };

/**
 * The helper added to a web page artifact's preview (never to the file). The preview runs in a
 * sandboxed frame the jam page can't look into, so this reports what the person selects, lets
 * them drag a box, and shows a spot again when a comment is clicked. It only talks to the page
 * that framed it; that page treats everything it hears as plain text.
 */
const ANNOTATOR = `(function(){
  if (window.__oaAnnotate) return; window.__oaAnnotate = true;
  function send(m){ m.oaAnnotate = true; try { parent.postMessage(m, '*'); } catch (e) {} }
  var timer;
  document.addEventListener('selectionchange', function(){
    clearTimeout(timer);
    timer = setTimeout(function(){ var s = String(window.getSelection() || '').replace(/\\s+/g, ' ').trim(); if (s.length > 1) send({type:'selection', text:s.slice(0, 500)}); }, 300);
  });
  function size(){ var d = document.documentElement, b = document.body; return { w: Math.max(d.scrollWidth, b ? b.scrollWidth : 0, 1), h: Math.max(d.scrollHeight, b ? b.scrollHeight : 0, 1) }; }
  function textIn(x, y, w, h){
    var out = [], seen = [];
    for (var i = 0; i < 5; i++) for (var j = 0; j < 5; j++) {
      var el = document.elementFromPoint(x + w * (i + .5) / 5, y + h * (j + .5) / 5);
      if (!el || seen.indexOf(el) >= 0) continue; seen.push(el);
      var s = String(el.innerText || el.alt || el.value || '').replace(/\\s+/g, ' ').trim();
      if (s && s.length < 200 && out.indexOf(s) < 0) out.push(s);
    }
    return out.join(' · ').slice(0, 300);
  }
  var layer = null, box = null, sx = 0, sy = 0;
  function areaMode(on){
    if (!on) { if (layer) { layer.remove(); layer = null; box = null; } return; }
    if (layer) return;
    layer = document.createElement('div');
    layer.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;z-index:2147483646;cursor:crosshair;background:rgba(124,58,237,.06);touch-action:none';
    layer.addEventListener('pointerdown', function(e){
      sx = e.clientX; sy = e.clientY;
      box = document.createElement('div');
      box.style.cssText = 'position:fixed;border:2px solid #7c3aed;background:rgba(124,58,237,.15);border-radius:3px;pointer-events:none';
      layer.appendChild(box); try { layer.setPointerCapture(e.pointerId); } catch (err) {}
    });
    layer.addEventListener('pointermove', function(e){
      if (!box) return;
      box.style.left = Math.min(sx, e.clientX) + 'px'; box.style.top = Math.min(sy, e.clientY) + 'px';
      box.style.width = Math.abs(e.clientX - sx) + 'px'; box.style.height = Math.abs(e.clientY - sy) + 'px';
    });
    layer.addEventListener('pointerup', function(e){
      if (!box) return;
      var x = Math.min(sx, e.clientX), y = Math.min(sy, e.clientY), w = Math.abs(e.clientX - sx), h = Math.abs(e.clientY - sy);
      box.remove(); box = null;
      if (w < 8 || h < 8) return;
      layer.style.display = 'none'; var text = textIn(x, y, w, h); var d = size();
      areaMode(false);
      send({type:'area', x:(x + window.scrollX) / d.w, y:(y + window.scrollY) / d.h, w:w / d.w, h:h / d.h, text:text});
    });
    document.addEventListener('keydown', function esc(e){ if (e.key === 'Escape') { document.removeEventListener('keydown', esc); if (layer) { areaMode(false); send({type:'area-cancelled'}); } } });
    document.documentElement.appendChild(layer);
  }
  var flash = null;
  function show(a){
    var d = size(); if (flash) flash.remove();
    flash = document.createElement('div');
    flash.style.cssText = 'position:absolute;z-index:2147483645;pointer-events:none;border:2px solid #7c3aed;background:rgba(124,58,237,.18);border-radius:4px;left:' + a.x * d.w + 'px;top:' + a.y * d.h + 'px;width:' + a.w * d.w + 'px;height:' + a.h * d.h + 'px';
    document.documentElement.appendChild(flash);
    window.scrollTo({ top: Math.max(0, a.y * d.h - 80), left: Math.max(0, a.x * d.w - 40), behavior: 'smooth' });
    setTimeout(function(){ if (flash) { flash.remove(); flash = null; } }, 4000);
  }
  window.addEventListener('message', function(e){
    var m = e.data || {}; if (!m.oaAnnotate || e.source !== parent) return;
    if (m.type === 'area-mode') areaMode(!!m.on);
    if (m.type === 'show') show(m);
    if (m.type === 'find' && window.find) { try { window.getSelection().removeAllRanges(); window.find(String(m.text || '').slice(0, 80)); } catch (err) {} }
  });
  send({type:'ready'});
})();`;

/** The page's HTML with the helper added before `</body>` (or at the end). */
export function withAnnotator(html: string): string {
  const script = `<script data-oa-annotate="">${ANNOTATOR}</script>`;
  const at = html.toLowerCase().lastIndexOf('</body>');
  return at >= 0 ? html.slice(0, at) + script + html.slice(at) : html + script;
}

/** Tell the helper in `frame` something. */
export function tellAnnotator(frame: HTMLIFrameElement | null, message: { type: 'area-mode'; on: boolean } | ({ type: 'show' } & Area) | { type: 'find'; text: string }): void {
  frame?.contentWindow?.postMessage({ oaAnnotate: true, ...message }, '*');
}
