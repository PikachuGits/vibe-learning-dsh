# Vibe Learning for DeepSeek Harness

把 [Vibe Learning](https://github.com/chimestone/vibe-learning) 做成 DeepSeek Harness 的原生插件。

问一句想学的，AI 边讲边给你画一张图——有哪几样东西、它们怎么连、背后是哪条规律。讲的是有先后的事，图会一页一页翻，边讲边画。

**AI 后端走 DSH 的 `ctx.llm`,用你已经接好的模型，不需要任何 API Key。**

## 它长什么样

点左侧侧边栏的 **Vibe Learning** 图标，在中间的主面板里学习。

- **问一句** → 文字 + AI 画的图（SVG），有先后的事会分页，点「下一步」往下翻
- **选中一段追问** → 选中回答里的文字，浮出「问 AI」，围绕那一段接着问，不重讲整页
- **复述** → 点回答右下角的「复述」，用自己的话讲一遍；AI 画出你讲的模型（讲错的标红、漏的画虚线空框），再画改过来的，两张对比
- **地图** → 顶栏按钮，把这一页的问答和追问按来路摆出来
- **模型选择** → 右上角可以给这个面板单独指定模型，不影响 DSH 全局设置

## 安装

```bash
# 1. 把仓库放到任意位置
git clone https://github.com/<你的用户名>/vibe-learning-dsh.git

# 2. 在 DSH 里：Plugins → Add plugin → 选这个目录
```

或者装成 bundle（需要 DSH 的 plugin_manager）：

```
install_bundle(target: "/path/to/vibe-learning-dsh")
```

装完**重启 DSH**（Client bundle 只在启动时扫描），左侧就会出现图标。

## 前置条件

- **DeepSeek Harness** —— [官方下载](https://github.com/deepseek-ai/deepseek-harness/releases)（桌面版或 Web 版），也可以从 npm 装：`npm i -g @deepseek-ai/dsh`
- 至少配好一个 LLM provider（DSH 里已经能正常对话就行）

不需要：Claude Code、API Key、额外的 Node 版本。

## 工作方式

```
插件面板（React）
   │  POST /api/vibe-learning/ask
   ▼
插件 Host（index.js）
   │  ctx.llm.stream({ provider, model, messages })
   ▼
DSH 已接好的模型（跟随你的选择，或面板里单独指定）
```

浏览器端不直连模型，也不持有任何凭据——提问统一走插件注册在 `ctx.webServer` 上的本机路由。

## 文件

| 文件 | 作用 |
|---|---|
| `index.js` | Host：`ctx.llm` 桥接、`answer-spec.md` 注入、模型列表 |
| `client.js` | Client：侧边栏图标、主面板、流式解析、SVG 渲染、翻页、复述 |
| `answer-spec.md` | 回答格式（来自上游 Vibe Learning，MIT） |
| `cordis.patch.yml` | 插件行声明 |
| `locale/` | 插件标题、描述（中英） |
| `docs/DETAIL.md` | 插件详情页文档 |

## 数据与隐私

- 不发送任何数据到第三方；提问走你自己的 DSH 模型配置
- 不保存学习记录（刷新页面即清空）
- 仓库里没有任何密钥、路径、个人信息

## 还没做

- 学习记录持久化（刷新丢失）
- 资料存档到项目 `files/`
- 自定主题与范围（现在用第一句话当标题）

## 协议

MIT。`answer-spec.md` 与 Vibe Learning 的产品设计来自 [chimestone/vibe-learning](https://github.com/chimestone/vibe-learning)（MIT），本仓库是把它移植成 DSH 原生插件的版本。

`icon.svg` 为本项目原创。
