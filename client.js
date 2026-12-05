// Vibe Learning 插件：Client 侧。
// 侧边栏图标 + 主面板。面板里：问一句 → 流式收到 JSON 行 → 边收边解析渲染。
//
// 回答格式（answer-spec.md）：一行一个 JSON 对象
//   {"t":"text","md":"..."}                                  文字
//   {"t":"view","kind":"draw","title":..,"alt":..,"svg":".."}  一张图
//   {"t":"view","kind":"steps","steps":[{"say":..}],"svg":".."} 一步步翻的图（单张 svg，图里 data-say="N" 标第 N 页出现）
window.__ModuleLoader__.load({
  id: '@local/vibe-learning',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useRef, useEffect, useCallback, useMemo } = React;

    const PANEL_ID = 'vibe-learning';
    const ASK_URL = '/api/vibe-learning/ask';

    // ==================== SVG 清理 ====================
    const FORBID_TAGS = new Set(['script', 'style', 'image', 'foreignobject', 'a', 'iframe', 'object', 'embed']);
    const ALLOW_ATTR = new Set([
      'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
      'd', 'points', 'transform', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
      'stroke-dasharray', 'stroke-dashoffset', 'opacity', 'fill-opacity', 'stroke-opacity', 'fill-rule',
      'clip-rule', 'font-size', 'font-family', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline',
      'letter-spacing', 'dx', 'dy', 'marker-end', 'marker-start', 'marker-mid', 'markerWidth', 'markerHeight',
      'refX', 'refY', 'orient', 'markerUnits', 'preserveAspectRatio', 'xmlns', 'id', 'class', 'style',
      'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'patternUnits',
      'patternTransform', 'maskUnits', 'clipPathUnits', 'pathLength', 'textLength', 'lengthAdjust',
      'shape-rendering', 'paint-order', 'vector-effect', 'overflow', 'white-space',
    ]);

    function sanitizeSvg(raw) {
      const src = String(raw ?? '').trim();
      if (!/^<svg[\s>]/i.test(src)) return '';
      if (typeof DOMParser === 'undefined') return '';
      let doc;
      try { doc = new DOMParser().parseFromString(src, 'image/svg+xml'); } catch { return ''; }
      const svg = doc.documentElement;
      if (!svg || svg.nodeName.toLowerCase() !== 'svg') return '';
      if (doc.querySelector('parsererror')) return '';
      const walk = (el) => {
        const tag = el.nodeName.toLowerCase();
        if (FORBID_TAGS.has(tag)) { el.remove(); return; }
        for (const attr of [...el.attributes]) {
          const name = attr.name;
          const lower = name.toLowerCase();
          if (lower.startsWith('on')) { el.removeAttribute(name); continue; }
          if (lower === 'href' || lower === 'xlink:href') { el.removeAttribute(name); continue; }
          if (lower === 'style') {
            if (/url\(\s*['"]?(?!#)/i.test(attr.value) || /expression\(/i.test(attr.value)) el.removeAttribute(name);
            continue;
          }
          if (!ALLOW_ATTR.has(name) && !lower.startsWith('data-') && !lower.startsWith('aria-')) {
            el.removeAttribute(name);
            continue;
          }
          // 属性值里的 url( 只允许引用页内 #id；不允许 http(s)、data:、//host
          // （fill="url(http://evil)" 会去加载远程资源）
          if (/url\(\s*['"]?\s*(?!#)/i.test(attr.value)) {
            el.setAttribute(name, String(attr.value).replace(/url\(\s*['"]?[^)]*\)/gi, 'none'));
          }
        }
        for (const child of [...el.children]) walk(child);
      };
      walk(svg);
      try { return new XMLSerializer().serializeToString(svg); } catch { return ''; }
    }

    let idSeq = 0;
    function prefixIds(svgText) {
      const pre = 'vl' + (++idSeq) + '-';
      const idMap = new Map();
      const idRe = /\sid="([^"]+)"/g;
      let m;
      while ((m = idRe.exec(svgText))) idMap.set(m[1], pre + m[1]);
      if (!idMap.size) return svgText;
      let out = svgText.replace(/\sid="([^"]+)"/g, (full, id) => ' id="' + (idMap.get(id) ?? id) + '"');
      out = out.replace(/url\(\s*['"]?#([^'")\s]+)['"]?\s*\)/g, (full, id) => (idMap.has(id) ? 'url(#' + idMap.get(id) + ')' : full));
      out = out.replace(/(xlink:href|href)="#([^"]+)"/g, (full, attr, id) => (idMap.has(id) ? attr + '="#' + idMap.get(id) + '"' : full));
      return out;
    }

    function svgBox(svgText) {
      const m = /viewBox\s*=\s*["']([^"']+)["']/i.exec(svgText);
      if (!m) return null;
      const parts = m[1].trim().split(/[\s,]+/).map(Number);
      if (parts.length !== 4 || !(parts[2] > 0)) return null;
      return { w: parts[2], h: parts[3] };
    }

    // ==================== 流式 JSON 解析 ====================
    function scan(text) {
      const objs = [];
      let depth = 0, start = -1, inStr = false, escp = false;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
          if (escp) escp = false;
          else if (ch === '\\') escp = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') { if (depth > 0) inStr = true; continue; }
        if (ch === '{') { if (depth === 0) start = i; depth++; }
        else if (ch === '}' && depth > 0) {
          depth--;
          if (depth === 0) {
            try { objs.push(JSON.parse(text.slice(start, i + 1))); } catch { /* 坏的跳过 */ }
            start = -1;
          }
        }
      }
      return { objs, tail: depth > 0 ? start : -1 };
    }

    function repair(s) {
      const stack = [];
      const cuts = [];
      let inStr = false, escp = false;
      const closers = () => stack.slice().reverse().map((c) => (c === '{' ? '}' : ']')).join('');
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (inStr) {
          if (escp) escp = false;
          else if (ch === '\\') escp = true;
          else if (ch === '"') inStr = false;
          continue;
        }
        if (ch === '"') inStr = true;
        else if (ch === '{' || ch === '[') stack.push(ch);
        else if (ch === '}' || ch === ']') { stack.pop(); cuts.push([i + 1, closers()]); }
        else if (ch === ',') cuts.push([i, closers()]);
      }
      const tries = [inStr ? s.slice(0, escp ? -1 : undefined).replace(/\\u[0-9a-fA-F]{0,3}$/, '') + '"' + closers() : s + closers()];
      for (let i = cuts.length - 1; i >= 0 && tries.length < 6; i--) {
        tries.push(s.slice(0, cuts[i][0]) + (inStr ? '"' : '') + cuts[i][1]);
      }
      for (const t of tries) {
        try { const o = JSON.parse(t); if (o && typeof o === 'object') return o; } catch { /* 下一个 */ }
      }
      return null;
    }

    function foldBlocks(raw) {
      const { objs, tail } = scan(raw);
      const done = objs.filter((o) => o && typeof o === 'object' && o.t);
      if (tail >= 0) {
        const partial = repair(raw.slice(tail));
        if (partial && partial.t) return done.concat([{ __partial: true, ...partial }]);
        // 还没解析出 t，就当作纯文本占位，别丢内容
        if (partial) return done.concat([{ __partial: true, __raw: raw.slice(tail) }]);
      }
      return done;
    }

    // ==================== Markdown（极简） ====================
    const codeStyle = {
      background: 'var(--dsw-alias-bg-muted, #1f2731)',
      padding: '1px 5px', borderRadius: 4, fontSize: '0.92em',
      fontFamily: 'ui-monospace, Menlo, monospace',
    };

    function renderMd(md, keyPrefix) {
      const text = String(md ?? '');
      const out = [];
      const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
      let last = 0, m, k = 0;
      const kp = keyPrefix ?? 'md';
      while ((m = re.exec(text))) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const tok = m[0];
        if (tok.startsWith('**')) out.push(h('strong', { key: kp + 'b' + k++ }, tok.slice(2, -2)));
        else out.push(h('code', { key: kp + 'c' + k++, style: codeStyle }, tok.slice(1, -1)));
        last = m.index + tok.length;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    }

    // ==================== 图的主题变量 ====================
    // AI 画的 SVG 用 var(--accent)、var(--ink) 这类变量上色（answer-spec.md 规定的写法）。
    // 这里给图块容器声明一套，并映射到 DSH 的主题，这样图在明暗两种主题下都看得清。
    const DIAGRAM_VARS = {
      '--ink': 'var(--dsw-alias-fg-primary, #e3e8ee)',
      '--ink-2': 'var(--dsw-alias-fg-secondary, #a8b2be)',
      '--ink-3': 'var(--dsw-alias-fg-muted, #737e8a)',
      '--rule': 'var(--dsw-alias-border-subtle, #27303b)',
      '--sheet': 'var(--dsw-alias-bg-base, #161c24)',
      '--paper': 'var(--dsw-alias-bg-muted, #0f141a)',
      '--code-bg': 'var(--dsw-alias-bg-muted, #1c242e)',
      '--accent': 'var(--dsw-alias-accent-base, #8d9cff)',
      '--accent-soft': 'var(--dsw-alias-accent-soft, #222a4d)',
      '--marker': 'var(--dsw-alias-marker, #d8b43f)',
      '--ok': 'var(--dsw-alias-fg-success, #5bc693)',
      '--r-causes': 'var(--dsw-alias-fg-warning, #f0a35e)',
      '--r-contrast': 'var(--dsw-alias-fg-danger, #f2867c)',
    };

    function diagramStyle(extra) {
      return Object.assign({}, DIAGRAM_VARS, extra);
    }

    // ==================== 图块 ====================
    // 一张静态图
    function DrawFigure({ svg, caption, maxW }) {
      const clean = useMemo(() => {
        const s = sanitizeSvg(svg);
        return s ? prefixIds(s) : '';
      }, [svg]);
      if (!clean) return null;
      return h('div', {
        style: diagramStyle({ display: 'flex', justifyContent: 'center', margin: '4px 0 18px' }),
        dangerouslySetInnerHTML: { __html: clean.replace(/^<svg/i, '<svg style="max-width:' + (maxW || 720) + 'px;width:100%;height:auto;display:block"') },
      });
    }

    // 一步步翻的图：单张 svg，图里 data-say="N" 的元素在第 N 页出现
    function StepsFigure({ block }) {
      const steps = Array.isArray(block.steps) ? block.steps : [];
      const total = Math.max(1, steps.length);
      const [cur, setCur] = useState(0); // 0-based
      const clean = useMemo(() => {
        const s = sanitizeSvg(block.svg || '');
        return s ? prefixIds(s) : '';
      }, [block.svg]);
      const box = useMemo(() => svgBox(clean || ''), [clean]);
      const hostRef = useRef(null);

      // 翻到第 cur 页：data-say 的元素按页码控制透明度
      useEffect(() => {
        const host = hostRef.current;
        if (!host) return;
        const page = cur + 1;
        host.querySelectorAll('[data-say]').forEach((el) => {
          const n = parseInt(String(el.getAttribute('data-say')), 10);
          if (!Number.isFinite(n)) return;
          // 还没到这一页：隐藏；已经翻过去：变淡；正好这一页：正常
          if (n > page) { el.style.opacity = '0'; el.style.pointerEvents = 'none'; }
          else if (n < page) { el.style.opacity = '0.42'; el.style.pointerEvents = 'none'; }
          else { el.style.opacity = '1'; el.style.pointerEvents = 'none'; }
          el.style.transition = 'opacity .35s';
        });
      }, [cur, clean]);

      if (!clean) {
        return h('div', { style: { fontSize: 12.5, opacity: 0.55, margin: '0 0 16px' } }, '（这张图还没写完）');
      }
      const maxW = box ? box.w : 720;
      return h('div', { style: diagramStyle({ margin: '4px 0 18px' }) },
        h('div', {
          ref: hostRef,
          style: { display: 'flex', justifyContent: 'center' },
          dangerouslySetInnerHTML: { __html: clean.replace(/^<svg/i, '<svg style="max-width:' + maxW + 'px;width:100%;height:auto;display:block"') },
        }),
        total > 1 ? h('div', {
          style: { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 10 },
        },
          h('button', { type: 'button', onClick: () => setCur((c) => Math.max(0, c - 1)), disabled: cur === 0, style: stepBtn(cur === 0) }, '上一步'),
          h('span', { style: { display: 'flex', gap: 6 } },
            steps.map((_, i) => h('button', {
              key: i,
              type: 'button',
              onClick: () => setCur(i),
              'aria-label': '第 ' + (i + 1) + ' 步',
              style: {
                width: 8, height: 8, padding: 0, borderRadius: 999, border: 0, cursor: 'pointer',
                background: i === cur ? 'var(--dsw-alias-accent-base, #8d9cff)' : 'var(--dsw-alias-border-subtle, #3a4553)',
              },
            })),
          ),
          h('button', { type: 'button', onClick: () => setCur((c) => Math.min(total - 1, c + 1)), disabled: cur >= total - 1, style: stepBtn(cur >= total - 1) }, '下一步'),
        ) : null,
      );
    }

    function stepBtn(disabled) {
      return {
        padding: '5px 12px', borderRadius: 7, fontSize: 12.5, cursor: disabled ? 'default' : 'pointer',
        opacity: disabled ? 0.4 : 1,
        border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
        background: 'transparent', color: 'inherit',
      };
    }

    // ==================== 块渲染 ====================
    function TextBlock({ block }) {
      return h('div', { style: { margin: '0 0 14px', whiteSpace: 'pre-wrap', lineHeight: 1.8, fontSize: 15 } }, renderMd(block.md));
    }

    function ViewBlock({ block }) {
      const isSteps = block.kind === 'steps' && Array.isArray(block.steps) && block.steps.length;
      return h('figure', { style: { margin: '0 0 6px' } },
        block.title ? h('figcaption', {
          style: { fontSize: 13, opacity: 0.72, margin: '0 0 8px' },
        }, block.title) : null,
        isSteps
          ? h(StepsFigure, { block })
          : (block.svg ? h(DrawFigure, { svg: block.svg }) : h('div', {
              style: { padding: '12px 14px', borderRadius: 9, border: '1px dashed var(--dsw-alias-border-subtle, #27303b)', fontSize: 12.5, opacity: 0.6 },
            }, '图还没写完')),
      );
    }

    function Block({ block }) {
      if (block.__raw) {
        return h('div', { style: { margin: '0 0 14px', whiteSpace: 'pre-wrap', lineHeight: 1.8, fontSize: 15 } }, block.__raw);
      }
      if (block.t === 'text') return h(TextBlock, { block });
      if (block.t === 'view') return h(ViewBlock, { block });
      if (block.t === 'formula') {
        return h('div', {
          style: { margin: '0 0 14px', padding: '10px 14px', borderRadius: 8, background: 'var(--dsw-alias-bg-muted, #1f2731)', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 14 },
        }, String(block.tex ?? ''));
      }
      if (block.t === 'saved') {
        return h('p', { style: { fontSize: 13, opacity: 0.7, margin: '0 0 12px' } },
          '存下了：' + String(block.path ?? '') + (block.note ? '（' + block.note + '）' : ''));
      }
      return null;
    }

    // ==================== 侧边栏图标 ====================
    function VibIcon(props) {
      const size = props?.size ?? 18;
      return h('svg', {
        viewBox: '0 0 24 24', width: size, height: size, 'aria-hidden': true,
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.7,
        strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('path', { d: 'M4 5.5A2.5 2.5 0 0 1 6.5 3H11v17H6.5A2.5 2.5 0 0 0 4 22.5z' }),
        h('path', { d: 'M20 5.5A2.5 2.5 0 0 0 17.5 3H13v17h4.5A2.5 2.5 0 0 1 20 22.5z' }),
      );
    }

    // ==================== 选中追问：工具条 ====================
    // 在回答里选中一段文字，浮出一个「问 AI」按钮，点了把它作为追问的锚点。
    function useSelectionBar(containerRef, onAskAbout) {
      const [bar, setBar] = useState(null); // { x, y, text }

      useEffect(() => {
        const host = containerRef.current;
        if (!host) return;

        const onUp = (ev) => {
          // 点在自己弹出的工具条上：不动
          if (ev.target?.closest?.('[data-vl-selbar]')) return;
          const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
          if (!sel || sel.isCollapsed || !sel.rangeCount) { setBar(null); return; }
          const text = String(sel.toString() ?? '').trim();
          if (!text || text.length > 800) { setBar(null); return; }
          // 选区必须在我们的容器里
          const range = sel.getRangeAt(0);
          if (!host.contains(range.commonAncestorContainer)) { setBar(null); return; }
          const rect = range.getBoundingClientRect();
          setBar({ x: rect.left + rect.width / 2, y: rect.top, text });
        };
        const onDown = (ev) => {
          if (ev.target?.closest?.('[data-vl-selbar]')) return;
          setBar(null);
        };
        const onScroll = () => setBar(null);

        document.addEventListener('mouseup', onUp);
        document.addEventListener('mousedown', onDown);
        host.addEventListener('scroll', onScroll, true);
        return () => {
          document.removeEventListener('mouseup', onUp);
          document.removeEventListener('mousedown', onDown);
          host.removeEventListener('scroll', onScroll, true);
        };
      }, [containerRef]);

      if (!bar) return null;
      return h('div', {
        'data-vl-selbar': '1',
        style: {
          position: 'fixed', left: bar.x, top: bar.y - 44, transform: 'translateX(-50%)',
          zIndex: 60, display: 'flex', gap: 2, padding: 4, borderRadius: 9,
          background: 'var(--dsw-alias-fg-primary, #16202b)',
          boxShadow: '0 6px 20px rgba(0,0,0,.35)',
        },
        onMouseDown: (e) => e.preventDefault(), // 别把选区弄丢
      },
        h('button', {
          type: 'button',
          onClick: () => {
            onAskAbout(bar.text);
            setBar(null);
            try { window.getSelection()?.removeAllRanges(); } catch { /* 无所谓 */ }
          },
          style: {
            border: 0, borderRadius: 6, padding: '6px 12px', fontSize: 13, cursor: 'pointer',
            background: 'transparent', color: 'var(--dsw-alias-bg-base, #fff)', whiteSpace: 'nowrap',
          },
        }, '问 AI'),
      );
    }

    // ==================== 模型选择器 ====================
    // 用 DSH 已经接好的 provider / model 列表（Host 的 /models 路由给）。
    // 选了只影响这个面板的提问，不动 DSH 全局设置。
    function ModelPicker({ value, onChange }) {
      const [open, setOpen] = useState(false);
      const [data, setData] = useState(null);
      const [err, setErr] = useState('');
      const boxRef = useRef(null);

      const load = useCallback(async () => {
        setErr('');
        try {
          const r = await fetch('/api/vibe-learning/models', { cache: 'no-store' });
          if (!r.ok) throw new Error('取不到模型列表');
          setData(await r.json());
        } catch (e) { setErr(String(e?.message ?? e)); }
      }, []);

      useEffect(() => {
        if (open && !data) load();
      }, [open, data, load]);

      // 点外面关掉
      useEffect(() => {
        if (!open) return;
        const onDown = (e) => { if (!boxRef.current?.contains(e.target)) setOpen(false); };
        document.addEventListener('mousedown', onDown);
        return () => document.removeEventListener('mousedown', onDown);
      }, [open]);

      const label = value?.model ? value.model : '跟随 DSH';

      return h('div', { ref: boxRef, style: { position: 'relative', flex: 'none' } },
        h('button', {
          type: 'button',
          onClick: () => setOpen((v) => !v),
          title: '这个面板用哪个模型',
          style: {
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '4px 10px', borderRadius: 7, fontSize: 12.5, cursor: 'pointer',
            border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
            background: 'transparent', color: 'inherit',
          },
        },
          h('span', { style: { opacity: 0.6, fontSize: 11 } }, '模型'),
          h('span', { style: { maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label),
          h('span', { style: { opacity: 0.5, fontSize: 10 } }, '▾'),
        ),
        open ? h('div', {
          style: {
            position: 'absolute', right: 0, top: 'calc(100% + 6px)', zIndex: 50,
            minWidth: 300, maxHeight: 400, overflowY: 'auto', padding: 6,
            borderRadius: 10, border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
            background: 'var(--dsw-alias-bg-base, #1b222c)',
            boxShadow: '0 10px 30px rgba(0,0,0,.4)',
          },
        },
          err ? h('p', { style: { margin: '6px 8px', fontSize: 12, color: 'var(--dsw-alias-fg-danger, #f2867c)' } }, err) : null,
          !data && !err ? h('p', { style: { margin: '6px 8px', fontSize: 12, opacity: 0.6 } }, '正在取模型…') : null,
          // 跟随 DSH
          h('button', {
            type: 'button',
            onClick: () => { onChange(null); setOpen(false); },
            style: itemStyle(!value),
          }, '跟随 DSH 当前模型'),
          data ? (data.providers || []).map((p) => h('div', { key: p.id },
            h('div', { style: { margin: '8px 8px 4px', fontSize: 11, opacity: 0.5, textTransform: 'uppercase', letterSpacing: '.04em' } }, p.name || p.id),
            (p.models && p.models.length) ? p.models.map((m) => h('button', {
              key: p.id + '/' + m.id,
              type: 'button',
              onClick: () => { onChange({ provider: p.id, model: m.id }); setOpen(false); },
              style: itemStyle(value && value.provider === p.id && value.model === m.id),
            }, m.name || m.id)) : h('div', { style: { margin: '2px 12px 6px', fontSize: 12, opacity: 0.4 } }, '（这个 provider 没列出模型）'),
          )) : null,
        ) : null,
      );
    }

    function itemStyle(active) {
      return {
        display: 'block', width: '100%', textAlign: 'left',
        padding: '7px 10px', borderRadius: 7, border: 0, cursor: 'pointer',
        fontSize: 13, background: active ? 'var(--dsw-alias-accent-base, #8d9cff)' : 'transparent',
        color: active ? 'var(--dsw-alias-fg-on-accent, #0f141a)' : 'inherit',
      };
    }

    // ==================== 主面板 ====================
    // 一页里可以有多个问答（主问答 + 顺着选中段落问出来的备注）。
    // qas: [{ id, q, raw, anchor, busy, err }]；anchor 是「从哪一段选中来的」
    function VibePanel() {
      const [q, setQ] = useState('');
      const [qas, setQas] = useState([]);
      const [info, setInfo] = useState('');
      const [topic, setTopic] = useState(null);
      const [idx, setIdx] = useState(0); // 左边的目录选中第几个
      const [model, setModel] = useState(null); // 插件里选的模型；null = 跟随 DSH
      const abortRef = useRef(null);
      const scrollRef = useRef(null);
      const seq = useRef(0);

      useEffect(() => {
        let alive = true;
        fetch('/api/vibe-learning/settings', { cache: 'no-store' })
          .then((r) => (r.ok ? r.json() : null))
          .then((j) => { if (alive && j) setInfo(j.provider && j.model ? `${j.provider} / ${j.model}` : '跟随 DSH 当前模型'); })
          .catch(() => {});
        return () => { alive = false; abortRef.current?.abort(); };
      }, []);

      useEffect(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      }, [qas]);

      const ask = useCallback(async (question, anchor, retell) => {
        const text = String(question ?? '').trim();
        // 复述是「他说的一句话」，可以比普通提问宽松
        if (!text && !retell) return;
        const id = 'qa' + (++seq.current);
        if (!topic) setTopic({ title: anchor ? '' : text, scope: '' });

        // 历史：已有的问答（不含自己）
        const history = qas
          .filter((x) => x.raw)
          .map((x) => ({ q: x.q, answer: plainText(x.raw) }))
          .slice(-5);

        setQas((prev) => prev.concat([{ id, q: text, raw: '', anchor: anchor || null, retellOf: retell || null, busy: true, err: '' }]));

        const ctl = new AbortController();
        abortRef.current = ctl;
        let acc = '';
        const patch = (fn) => setQas((prev) => prev.map((x) => (x.id === id ? fn(x) : x)));

        try {
          const body = { question: text, topic: topic || { title: text }, history };
          if (model) body.model = model;
          if (retell) body.retell = retell;
          if (anchor) {
            body.anchor = anchor;
            body.question = '关于这里：「' + String(anchor).slice(0, 600) + '」\n\n' + text;
          }
          const r = await fetch(ASK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
            signal: ctl.signal,
          });
          if (!r.ok || !r.body) throw new Error('连不上插件服务');
          const reader = r.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let i;
            while ((i = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, i).trim();
              buf = buf.slice(i + 1);
              if (!line) continue;
              let m;
              try { m = JSON.parse(line); } catch { continue; }
              if (typeof m.delta === 'string') {
                acc += m.delta;
                patch((x) => ({ ...x, raw: acc }));
              } else if (m.error) {
                patch((x) => ({ ...x, err: m.message || m.error }));
              }
            }
          }
        } catch (e) {
          if (e?.name !== 'AbortError') patch((x) => ({ ...x, err: String(e?.message ?? e) }));
        } finally {
          patch((x) => ({ ...x, busy: false }));
          abortRef.current = null;
        }
      }, [qas, topic, model]);

      const stop = () => { abortRef.current?.abort(); };

      // 复述：点某个回答的「复述」，开一个新的问答，问的是「用自己的话讲一遍」
      const startRetell = useCallback((srcQa) => {
        if (!srcQa?.raw) return;
        const views = foldBlocks(srcQa.raw)
          .filter((b) => b.t === 'view')
          .map((b) => '图「' + (b.title || b.kind || '') + '」' + (b.alt ? '：' + b.alt : ''))
          .join('\n');
        const retell = {
          q: srcQa.q,
          answer: plainText(srcQa.raw),
          views,
        };
        ask('', null, retell);
      }, [ask]);

      const onAskAbout = useCallback((selectedText) => {
        // 选中一段 → 立刻开一个新的追问（预填问题，等用户补一句）
        ask(selectedText, selectedText);
      }, [ask]);

      const bar = useSelectionBar(scrollRef, onAskAbout);

      // 目录：每一问一条
      // 地图：把这一页的问答按先后和「从哪段追问来的」摆成一张关系图
      const [showMap, setShowMap] = useState(false);
      const mapView = showMap && qas.length ? h('div', {
        style: {
          flex: 1, minHeight: 0, overflowY: 'auto', padding: '20px 24px',
          background: 'var(--dsw-alias-bg-muted, #0f141a)',
        },
      },
        h('div', { style: { maxWidth: 760, margin: '0 auto' } },
          h('p', { style: { fontSize: 12.5, opacity: 0.6, margin: '0 0 14px' } },
            '这一页一路是怎么问下来的。竖线是从上一问分出来的追问。'),
          qas.map((x, i) => h('div', {
            key: x.id,
            style: {
              display: 'flex', gap: 10, marginBottom: 8,
              marginLeft: x.anchor ? 22 : 0,
            },
          },
            h('div', {
              style: {
                flex: 'none', width: 3, borderRadius: 2,
                background: x.anchor ? 'var(--dsw-alias-accent-base, #8d9cff)' : 'var(--dsw-alias-border-subtle, #3a4553)',
              },
            }),
            h('button', {
              type: 'button',
              onClick: () => { setShowMap(false); setIdx(i); },
              style: {
                flex: 1, textAlign: 'left', padding: '9px 12px', borderRadius: 8, cursor: 'pointer',
                border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
                background: 'var(--dsw-alias-bg-base, #161c24)', color: 'inherit', fontSize: 13.5,
              },
            },
              h('div', { style: { fontWeight: 500, marginBottom: x.anchor ? 4 : 0 } },
                (x.anchor ? '追问：' : '问：') + x.q.slice(0, 60)),
              x.anchor ? h('div', { style: { fontSize: 12, opacity: 0.6 } },
                '从「' + String(x.anchor).slice(0, 50) + '…」来的') : null,
            ),
          )),
        ),
      ) : null;

      const toc = qas.length > 1 ? h('nav', {
        style: {
          flex: 'none', display: 'flex', gap: 6, overflowX: 'auto', padding: '8px 20px',
          borderBottom: '1px solid var(--dsw-alias-border-subtle, #27303b)',
        },
      }, qas.map((x, i) => h('button', {
        key: x.id,
        type: 'button',
        onClick: () => setIdx(i),
        title: x.q,
        style: {
          flex: 'none', maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
          padding: '4px 10px', borderRadius: 999, fontSize: 12, cursor: 'pointer',
          border: '1px solid ' + (i === idx ? 'transparent' : 'var(--dsw-alias-border-subtle, #27303b)'),
          background: i === idx ? 'var(--dsw-alias-accent-base, #8d9cff)' : 'transparent',
          color: i === idx ? 'var(--dsw-alias-fg-on-accent, #0f141a)' : 'inherit',
        },
      }, (x.anchor ? '追问：' : '') + x.q.slice(0, 20)))) : null;

      return h('div', {
        style: {
          display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0,
          background: 'var(--dsw-alias-bg-base, #161c24)',
          color: 'var(--dsw-alias-fg-primary, #e3e8ee)',
        },
      },
        h('header', {
          style: {
            padding: '12px 20px', borderBottom: '1px solid var(--dsw-alias-border-subtle, #27303b)',
            display: 'flex', alignItems: 'baseline', gap: 12, flex: 'none',
          },
        },
          h('strong', { style: { fontSize: 15 } }, 'Vibe Learning'),
          h('span', { style: { fontSize: 12, opacity: 0.6 } }, model ? (model.provider + ' / ') : info),
          h('span', { style: { flex: 1 } }),
          h(ModelPicker, { value: model, onChange: setModel }),
          qas.length ? h('button', {
            type: 'button',
            onClick: () => setShowMap((v) => !v),
            title: '这一页的问答是怎么来的',
            style: {
              padding: '4px 11px', borderRadius: 7, fontSize: 12.5, cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
              background: showMap ? 'var(--dsw-alias-accent-base, #8d9cff)' : 'transparent',
              color: showMap ? 'var(--dsw-alias-fg-on-accent, #0f141a)' : 'inherit',
            },
          }, '地图') : null,
        ),
        toc,
        mapView,
        h('div', { ref: scrollRef, style: { flex: 1, minHeight: 0, overflowY: 'auto', padding: '20px 24px', display: showMap ? 'none' : 'flex', flexDirection: 'column' } },
          h('div', { style: { maxWidth: 760, margin: '0 auto', width: '100%' } },
            !qas.length ? h('p', { style: { opacity: 0.45, fontSize: 14, lineHeight: 1.8 } },
              '问一句想学的东西。AI 会一边讲一边给你画一张图——有哪几样东西、它们怎么连、背后是哪条规律。') : null,
            qas.map((x, i) => h(QaItem, { key: x.id, qa: x, index: i, onRetell: startRetell })),
          ),
        ),
        h('form', {
          onSubmit: (e) => { e.preventDefault(); const t = q.trim(); if (!t) return; setQ(''); ask(t, null); },
          style: { flex: 'none', borderTop: '1px solid var(--dsw-alias-border-subtle, #27303b)', padding: '10px 24px 12px' },
        },
          h('div', { style: { maxWidth: 760, margin: '0 auto', display: 'flex', gap: 8 } },
            h('input', {
              value: q,
              onChange: (e) => setQ(e.target.value),
              placeholder: '想学什么？',
              style: {
                flex: 1, padding: '10px 13px', borderRadius: 9, fontSize: 14.5,
                border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
                background: 'var(--dsw-alias-bg-muted, #1c242e)',
                color: 'inherit', outline: 'none',
              },
            }),
            h('button', { type: 'submit', disabled: !q.trim(), style: btnStyle(!q.trim()) }, '问'),
          ),
        ),
        bar,
      );
    }

    // 一问一答
    function QaItem({ qa, index, onRetell }) {
      const blocks = useMemo(() => foldBlocks(qa.raw), [qa.raw]);
      const canRetell = !qa.busy && qa.raw && !qa.retellOf;
      return h('section', { style: { margin: index ? '28px 0 0' : '0 0 0', paddingTop: index ? 20 : 0, borderTop: index ? '1px solid var(--dsw-alias-border-subtle, #27303b)' : 'none' } },
        qa.anchor
          ? h('p', { style: { fontSize: 12.5, opacity: 0.6, margin: '0 0 8px', borderLeft: '3px solid var(--dsw-alias-accent-base, #8d9cff)', paddingLeft: 10 } },
              '追问「' + String(qa.anchor).slice(0, 80) + (String(qa.anchor).length > 80 ? '…' : '') + '」')
          : null,
        qa.err ? h('p', { style: { color: 'var(--dsw-alias-fg-danger, #f2867c)', fontSize: 13, margin: '0 0 12px' } }, qa.err) : null,
        blocks.map((b, i) => h(Block, { key: i, block: b })),
        qa.busy && !qa.raw ? h('p', { style: { opacity: 0.5, fontSize: 13.5 } }, '在想…') : null,
        canRetell ? h('div', { style: { marginTop: 10, display: 'flex', justifyContent: 'flex-end' } },
          h('button', {
            type: 'button',
            onClick: () => onRetell(qa),
            title: '用自己的话讲一遍，让 AI 看看你哪里想错了',
            style: {
              padding: '5px 12px', borderRadius: 7, fontSize: 12.5, cursor: 'pointer',
              border: '1px solid var(--dsw-alias-border-subtle, #27303b)',
              background: 'transparent', color: 'inherit', opacity: 0.75,
            },
          }, '复述'),
        ) : null,
      );
    }

    function plainText(raw) {
      return foldBlocks(raw)
        .filter((b) => b.t === 'text' && b.md)
        .map((b) => b.md)
        .join('\n')
        .slice(0, 800);
    }

    function btnStyle(disabled) {
      return {
        padding: '10px 20px', borderRadius: 9, border: 0, fontSize: 14.5,
        cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1,
        background: 'var(--dsw-alias-accent-base, #8d9cff)',
        color: 'var(--dsw-alias-fg-on-accent, #0f141a)',
      };
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
          { name: 'sidebar.panellist', id: PANEL_ID, order: 60, label: () => 'Vibe Learning' },
          VibIcon,
        ));
        ctx.slots.inject('main', () => ctx.slots.register(
          { name: 'main', key: PANEL_ID },
          VibePanel,
        ));
      },
    };
  },
});
