// Vibe Learning 插件：Host 侧。
// POST /api/vibe-learning/ask  —— 把页面发来的材料交给 DSH 当前接入的模型（ctx.llm），
//                                  按 NDJSON 流式写回；不需要任何 API Key。
// GET  /api/vibe-learning/settings —— 当前 provider / model。
// GET  /api/vibe-learning/models   —— 可选的全部 provider / model，给页面上的模型选择器用。
// 插件里选的模型只影响这个面板的提问，不动 DSH 全局的模型选择。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const inject = ['webServer', 'llm'];

const ROUTE = '/api/vibe-learning';
const HERE = path.dirname(fileURLToPath(import.meta.url));

// 回答格式：启动时读一次，热更新时重新读
function readSpec() {
  try { return fs.readFileSync(path.join(HERE, 'answer-spec.md'), 'utf8'); } catch { return ''; }
}
const SPEC = readSpec();

const DEFAULT_LEARNER = '没有特别说明。当他从零学起：讲真概念、真术语，每个术语紧跟一句大白话；图上的字写成完整的话，不用暗号式的缩写。';

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};

  function currentTarget() {
    if (cfg.provider && cfg.model) return { provider: cfg.provider, model: cfg.model };
    try {
      const svc = ctx.get('agentDefaultModel');
      const sel = svc?.currentSelection?.();
      if (sel?.provider && sel?.model) return { provider: sel.provider, model: sel.model };
    } catch { /* 用兜底 */ }
    return { provider: '', model: '' };
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE + '/ask',
    handler: (req, res) => ask(ctx, req, res, currentTarget(), cfg),
  }));

  // 可选模型列表：provider → 它的模型。给页面上的下拉框用
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE + '/models',
    handler: async (req, res) => {
      const out = { current: currentTarget(), providers: [] };
      try {
        const providers = typeof ctx.llm.listProviders === 'function' ? ctx.llm.listProviders() : [];
        out.providers = await Promise.all((providers ?? []).map(async (p) => {
          const id = p?.id ?? p?.provider ?? String(p);
          let models = [];
          try {
            if (typeof ctx.llm.listModels === 'function') {
              const list = await ctx.llm.listModels(id);
              models = (list ?? []).map((m) => ({ id: m?.id ?? String(m), name: m?.name ?? m?.id ?? String(m) }));
            }
          } catch { /* 这个 provider 列不出来就只给 provider */ }
          return { id, name: p?.name ?? id, models };
        }));
      } catch (e) { out.error = String(e?.message ?? e); }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(out));
    },
  }));

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: ROUTE + '/settings',
    handler: (req, res) => {
      const t = currentTarget();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ provider: t.provider, model: t.model, hasSpec: !!SPEC }));
    },
  }));
}

// 把一次提问拼成给模型的完整材料（照上游 template.html 的 buildPrompt 的意思简化）
function buildPrompt(body) {
  const topic = body?.topic && typeof body.topic === 'object' ? body.topic : {};
  const history = Array.isArray(body?.history) ? body.history.slice(-5) : [];
  const question = typeof body?.question === 'string' ? body.question : '';
  const anchor = typeof body?.anchor === 'string' && body.anchor.trim() ? body.anchor.trim() : '';
  const retell = body?.retell && typeof body.retell === 'object' ? body.retell : null;

  const recent = history
    .map((qa) => '问：' + String(qa?.q ?? '') + '\n答：' + String(qa?.answer ?? '').slice(0, 400))
    .join('\n\n') || '（这一页还没有问答）';

  return [
    '你是学习者的导师。他在自己电脑上的学习页面里问你问题；页面会把你的输出画成带图的回答。',
    '学习者：' + (typeof body?.learner === 'string' && body.learner.trim() ? body.learner.trim() : DEFAULT_LEARNER),
    '主题：' + String(topic.title ?? '') + (topic.scope ? '。他想弄懂：' + String(topic.scope) : ''),
    topic.brief ? '【底稿：整理好的背景】\n' + String(topic.brief) : '',
    '【回答格式】\n' + SPEC,
    // 复述：他用自己的话讲了一遍，要和原回答对比，画出他讲的模型、指出对错
    retell
      ? '【这是一页复述】他在用自己的话讲他理解的模型，讲的是下面这个回答。照回答格式里「复述」那一节做：先画他讲的模型（讲错的用红色标出，漏掉的要紧东西画成虚线空框），再画改过来的模型（和他那张摆法尽量一致，改动处用主色点出来）。\n\n【他要复述的回答】\n问：' + String(retell.q ?? '') + '\n答：' + String(retell.answer ?? '') + (retell.views ? '\n' + String(retell.views) : '') : '',
    // 选中一段追问：围绕那一段答，别把整页重讲一遍
    anchor && !retell ? '【这是一条追问】他在上面的回答里选中了这一段来问，围绕这一段回答，不要重讲整页：\n「' + anchor + '」' : '',
    '【这一页最近的问答】\n' + recent,
    (retell ? '【他现在讲】\n' : '【他现在问】\n') + question,
  ].filter(Boolean).join('\n\n');
}

async function ask(ctx, req, res, target, cfg) {
  const body = await readJson(req);
  const prompt = buildPrompt(body);
  if (!prompt.trim() || !String(body?.question ?? '').trim()) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'question' }));
    return;
  }

  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
  const send = (o) => { if (!res.writableEnded && !res.destroyed) res.write(JSON.stringify(o) + '\n'); };
  const controller = new AbortController();
  res.on('close', () => controller.abort());

  let text = '';
  try {
    // 页面上选了模型就用它，否则跟随 DSH 当前模型
    const pick = body?.model && typeof body.model === 'object' ? body.model : null;
    const useProvider = (pick && String(pick.provider ?? '').trim()) || target.provider;
    const useModel = (pick && String(pick.model ?? '').trim()) || target.model;
    const messages = [{ role: 'user', content: [{ type: 'text', text: prompt }] }];
    const options = { messages, signal: controller.signal };
    if (useProvider) options.provider = useProvider;
    if (useModel) options.model = useModel;
    if (typeof cfg.systemPrompt === 'string' && cfg.systemPrompt.trim()) options.system = cfg.systemPrompt;
    for await (const chunk of ctx.llm.stream(options)) {
      if (chunk?.type === 'text-delta' && chunk.text) {
        text += chunk.text;
        send({ delta: chunk.text });
      } else if (chunk?.type === 'finish') {
        if (chunk.kind === 'error' || chunk.kind === 'aborted') {
          send({ error: chunk.kind === 'aborted' ? 'cancelled' : 'upstream_error', message: String(chunk.failure?.code ?? chunk.kind), text });
          return res.end();
        }
      }
    }
    send({ done: true, text, provider: useProvider || 'default', model: useModel || 'default' });
    res.end();
  } catch (e) {
    send({ error: 'upstream_error', message: String(e?.message ?? e), text });
    try { res.end(); } catch { /* 已经关了 */ }
  }
}

function readJson(req) {
  return new Promise((resolve) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}
