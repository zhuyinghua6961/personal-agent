import { snapshotAnswer, snapshotIntent } from './dev-web-snapshots.js';
import { attachmentQAPlan, attachmentQAAnswer } from './dev-attachment-qa.js';
import { registerBuiltinToolFixture } from './dev-builtin-tools.js';
import { setTimeout as delay } from 'node:timers/promises';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { streamSSE } from 'hono/streaming';

const port = Number(process.env.LOCAL_MOCK_PORT);
const key = process.env.LOCAL_MODEL_KEY;
if (process.env.NODE_ENV === 'production' || !key || !Number.isInteger(port) || port < 1024 || port > 65535) {
  throw new Error('Set LOCAL_MOCK_PORT and LOCAL_MODEL_KEY for the loopback mock provider.');
}

const app = new Hono();
registerBuiltinToolFixture(app, key);
const keyFor = (provider: string) => provider === 'paired-b' ? key + '-b' : key;
const contextCalls: unknown[] = [];
const executionCalls: object[] = [];
const adaptiveCalls: object[] = [];
app.get('/adaptive-calls', (c) => c.req.header('Authorization') === 'Bearer ' + key
  ? c.json(adaptiveCalls) : c.notFound());
app.get('/execution-calls', (c) => c.req.header('Authorization') === 'Bearer ' + key
  ? c.json(executionCalls) : c.notFound());
let releaseContext: (() => void) | undefined;
let catalogMode = 'full';
app.put('/catalog-fixture-mode', async (c) => {
  if (c.req.header('Authorization') !== 'Bearer ' + key) return c.notFound();
  const { mode } = await c.req.json();
  if (!['full', 'trimmed', 'unavailable', 'execution'].includes(mode)) return c.body(null, 400);
  catalogMode = mode;
  return c.body(null, 204);
});
app.get('/context-calls', (c) => c.req.header('Authorization') === 'Bearer ' + key
  ? c.json(contextCalls) : c.notFound());
app.post('/context-release', (c) => {
  if (c.req.header('Authorization') !== 'Bearer ' + key) return c.notFound();
  releaseContext?.();
  return c.body(null, 204);
});

const followUpPromptPrefix = 'Suggest three or four short follow-up messages';
const fixtureFollowUps = ['华东区哪些品类下滑最多？', '主要是订单变少，还是客单价下降？',
  '把各区域的销售额和降幅画成图。', '哪些数据能验证这个结论？'];

const responsesKey = key + '-responses';
const responsesCalls: { path: string; input: { role: string; content: unknown }[]; instructions: unknown;
  reasoning: unknown; stream: boolean; store: unknown; tools: unknown }[] = [];
app.get('/responses-fixture-calls', (c) => c.req.header('Authorization') === 'Bearer ' + key
  ? c.json(responsesCalls) : c.notFound());

app.get('/vendor/responses/v1/models', (c) => {
  if (c.req.header('Authorization') !== 'Bearer ' + responsesKey) return c.body(null, 401);
  return c.json({ data: [{ id: 'responses-chat', name: 'Responses 模拟聊天模型', supported_reasoning_efforts: ['low', 'high'] }] });
});

app.post('/vendor/:variant/v1/responses', async (c) => {
  if (!['responses', 'manual'].includes(c.req.param('variant'))) return c.notFound();
  if (c.req.header('Authorization') !== 'Bearer ' + responsesKey) {
    return c.json({ error: { message: 'mock private Responses diagnostics' } }, 401);
  }
  const { model, input, instructions, reasoning, stream, store, previous_response_id, tools } = await c.req.json();
  if (!Array.isArray(input) || previous_response_id !== undefined || store !== false) return c.body(null, 400);
  if (!['responses-chat', 'responses-manual'].includes(model)) return c.notFound();
  responsesCalls.push({ path: c.req.path, input, instructions, reasoning, stream, store, tools });
  if (responsesCalls.length > 100) responsesCalls.shift();
  const result = (text: string) => ({
    status: 'completed', usage: { input_tokens: 12, output_tokens: 6 },
    output: [
      ...(tools?.some(({ type }: { type: string }) => type === 'web_search')
        ? [{ type: 'web_search_call', id: 'mock-search', status: 'completed', action: { type: 'search' } }] : []),
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text,
        ...(tools && { annotations: [{ type: 'url_citation', url: 'https://example.com/responses', title: '模拟联网来源',
          start_index: 0, end_index: 9 }] }) }] },
    ],
  });
  if (!stream) {
    const followUp = typeof instructions === 'string' && instructions.startsWith(followUpPromptPrefix);
    return c.json(result(followUp ? JSON.stringify({ questions: fixtureFollowUps }) : 'OK'));
  }

  const latest = input.at(-1)?.content;
  const text = latest === 'responses second turn'
    ? input.some(({ role, content }) => role === 'assistant' && content === 'Responses first answer') &&
      input.some(({ role, content }) => role === 'user' && content === 'responses first turn')
      ? 'Responses remembered both earlier messages' : 'Responses history missing'
    : 'Responses first answer';
  return streamSSE(c, async (sse) => {
    const send = (type: string, fields: object) => sse.writeSSE({ event: type, data: JSON.stringify({ type, ...fields }) });
    await send('response.output_text.delta', { delta: text });
    await send('response.completed', { response: result(text) });
  });
});

app.get('/healthz', (c) => c.json({ status: 'ok' }));
app.get('/:provider/v1/models', async (c) => {
  const provider = c.req.param('provider');
  if (!['a', 'b', 'paired-b', 'long', 'slow', 'empty', 'adaptive'].includes(provider)) return c.notFound();
  if (c.req.header('Authorization') !== 'Bearer ' + keyFor(provider)) return c.json({ error: { message: 'Invalid mock credential' } }, 401);
  if (provider === 'a' && catalogMode === 'unavailable') return c.body(null, 503);
  if (provider === 'slow') await delay(12_000);
  const models = provider === 'long' ? Array.from({ length: 120 }, (_, i) => 'mock-catalog-' + (i + 1))
    : provider === 'empty' ? [] : provider === 'a' && catalogMode === 'trimmed' ? ['mock-chat-v2']
      : ['mock-chat-v1', 'mock-chat-v2', 'mock-family/chat-v3',
        ...(provider === 'a' && catalogMode === 'execution' ? ['deepseek-v4-pro'] : [])];
  const cursor = c.req.query('after');
  const offset = cursor ? models.indexOf(cursor) + 1 : 0;
  const page = models.slice(offset, offset + (provider === 'long' ? 20 : 2));
  return c.json({ object: 'list', data: page.map(id => ({ id,
    ...(id === 'mock-chat-v1' && { name: '共享聊天模型' }),
    ...(provider === 'a' && id === 'deepseek-v4-pro' && {
      capabilities: { reasoning: { efforts: ['none', 'high', 'max'], modes: ['enabled', 'disabled'] } },
    }),
    ...(provider === 'adaptive' && id === 'mock-chat-v1' && { supported_reasoning_efforts: ['low', 'medium'] }),
    ...(provider === 'adaptive' && id === 'mock-chat-v2' && { capabilities: { reasoning: { efforts: ['medium', 'high'] } } }) })), has_more: offset + page.length < models.length,
    last_id: page.at(-1) });
});
app.post('/:provider/v1/chat/completions', async (c) => {
  const provider = c.req.param('provider');
  if (!['a', 'b', 'paired-b', 'adaptive'].includes(provider)) return c.notFound();
  if (c.req.header('Authorization') !== 'Bearer ' + keyFor(provider)) {
    return c.json({ error: { message: 'Invalid mock credential' } }, 401);
  }
  const request = await c.req.json();
  const base = { id: 'mock-completion', model: request.model, created: Math.floor(Date.now() / 1000) };
  const parts = [`Mock ${provider.toUpperCase()} / ${request.model}`, ' | first', ' | second', ' | third', ' | complete'];
  const latest = request.messages.at(-1).content as string;
  const system = request.messages[0]?.content;
  const localFixture = typeof latest === 'string' && /^desktop-local-fixture (\{[^\r\n]*\})/m.exec(latest);
  if (localFixture && typeof system === 'string' && system.includes("The user's workspace is on their desktop.")) {
    const { actions } = JSON.parse(localFixture[1]) as { actions: { name: string; args: unknown; skill?: string; remote?: boolean }[] };
    const completed = request.messages.filter(({ content }: { content: unknown }) =>
      typeof content === 'string' && content.startsWith('Committed action and result (data), call ID ')).length;
    const action = actions[completed];
    const catalog = request.messages.find(({ content }: { content: unknown }) =>
      typeof content === 'string' && content.startsWith('Available MCP tools (schema data):\n'))?.content;
    const remote = action?.remote && catalog
      ? (JSON.parse(catalog.slice(catalog.indexOf('\n') + 1).split(' If an MCP call returns', 1)[0]) as { id: string; name: string }[])
        .find(({ name }) => name === action.name)
      : undefined;
    const content = JSON.stringify(action?.skill ? { kind: 'skill', skill: { id: action.skill } }
      : remote ? { kind: 'mcp', tool: { name: remote.id, args: action.args } }
      : action && !action.remote ? { kind: 'tool', tool: { name: action.name, args: action.args } }
      : { kind: 'finalize' });
    parts.splice(0, parts.length, content);
  } else if (localFixture && request.stream) {
    parts.splice(0, parts.length, '本机任务步骤已回传。', '请打开执行过程核对结果。');
  }
  const intent = (() => {
    if (request.stream || typeof latest !== 'string' || !latest.startsWith('{')) return;
    try {
      const data = JSON.parse(latest);
      if (typeof data.question === 'string' && Array.isArray(data.linkCandidates)) return data;
    } catch {
      // A chat message may start with a brace without being an Intent payload.
      return undefined;
    }
  })();
  const intentResponse = () => {
    const { question, hasAttachments, webAllowed, linkCandidates } = intent;
    if (/^desktop-local-fixture /m.test(question)) {
      return JSON.stringify({ web: 'none', attachment: false, clarify: false, links: [], topic: '' });
    }
    if (question === '搜索一下人工智能最新进展，整理成 PDF 文档') {
      // Exercise delivery when Intent recognizes the research but omits the export.
      return JSON.stringify({ web: 'search_then_read_multiple', attachment: false, clarify: false, links: [],
        topic: '人工智能最新进展', skill: { id: 'research-brief' } });
    }
    const exportFormat = /^export-fixture (markdown|docx|pdf|xlsx)\b/.exec(question)?.[1];
    if (exportFormat && intent.exportFormats?.includes(exportFormat)) {
      return JSON.stringify({ web: 'none', attachment: hasAttachments, clarify: false, links: [], topic: '',
        export: { format: exportFormat, target: 'current' } });
    }
    if (intent.exportFormats?.length && question === '请生成一份可下载的经营简报') {
      const format = intent.clarification?.notes?.some((note: string) => note === '请用 Markdown') ? 'markdown' : 'unspecified';
      return JSON.stringify({ web: 'none', attachment: false, clarify: false, links: [], topic: '',
        export: { format, target: 'current' } });
    }
    if (intent.exportFormats?.length && question === '生成 10000 字的小说') {
      return JSON.stringify({ web: 'none', attachment: false, clarify: false, links: [], topic: '',
        export: { format: 'unspecified', target: 'current' } });
    }
    const snapshot = snapshotIntent(question, linkCandidates);
    if (snapshot) return JSON.stringify({ attachment: false, clarify: false, links: [], topic: '', ...snapshot });
    const read = webAllowed && linkCandidates.length > 0 && /读取|请读|fetch/.test(question);
    const search = webAllowed && /^(?:web-search|搜索最新信息|fixture-|profile web search|responses second turn)/.test(question);
    const qa = attachmentQAPlan(intent);
    if (qa) return JSON.stringify(qa);
    return JSON.stringify({ web: read ? 'read' : search ? 'search' : 'none', attachment: hasAttachments, clarify: false,
      links: read ? [linkCandidates[0].id] : [], topic: search ? question : '' });
  };
  const imageParts = Array.isArray(latest) ? latest as { type: string; image_url?: { url: string }; text?: string }[] : [];
  if (!request.stream && String(request.model).startsWith('qa-vision-')) {
    const image = imageParts.find(({ type }) => type === 'image_url')?.image_url?.url;
    const question = imageParts.find(({ type }) => type === 'text')?.text ?? '';
    if (!image?.startsWith('data:image/')) return c.body(null, 400);
    const content = question.includes('Name the color and shape') ? 'blue circle'
      : question.includes('qa-slide-layout') && image.startsWith('data:image/jpeg;') ? '第 7 页的图表在标题下方居中。'
      : '红色报错字段在对话框的左下方。';
    return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
  }
  if (request.stream && typeof latest === 'string' && latest.startsWith('qa-')) {
    const answer = attachmentQAAnswer(latest, request.messages);
    return streamSSE(c, async (stream) => {
      const send = (delta: object, finish_reason: string | null = null) =>
        stream.writeSSE({ data: JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) });
      await send({ content: answer });
      await send({}, 'stop');
      await stream.writeSSE({ data: '[DONE]' });
    });
  }
  if (String(request.model).startsWith('context-')) {
    contextCalls.push(request);
    if (contextCalls.length > 100) contextCalls.shift();
  }
  if (provider === 'adaptive') {
    adaptiveCalls.push({ model: request.model, content: latest, stream: request.stream === true,
      effort: request.reasoning_effort, reasoning: request.reasoning, thinking: request.thinking, enableThinking: request.enable_thinking });
    if (adaptiveCalls.length > 100) adaptiveCalls.shift();
  }
  if ((request.model === 'deepseek-v4-pro' || String(request.model).startsWith('execution-'))) {
    const tools = request.tools?.map(({ type }: { type: string }) => type);
    const imagePart = request.messages.at(-1).content?.[0]?.image_url?.url;
    const hasWebSources = request.messages.some(({ content }: { content: unknown }) =>
      typeof content === 'string' && content.includes('DeepSeek fixture') && content.startsWith('External web sources'));
    executionCalls.push({ latest, hasWebSources, model: request.model, thinking: request.thinking, effort: request.reasoning_effort, tools,
      image: typeof imagePart === 'string' && /^data:image\//.test(imagePart) });
    if (executionCalls.length > 100) executionCalls.shift();
    if (request.model === 'execution-fail' && request.stream) return c.json({ error: { message: 'mock main model failed' } }, 503);
    if (request.model === 'execution-bad') {
      if (imagePart) return c.json({ error: { message: 'mock auxiliary error' } }, 503);
      return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content: '{"intent":"invalid"}' }, finish_reason: 'stop' }] });
    }
    if (request.model === 'execution-good') {
      const content = imagePart ? JSON.stringify({ text: '扫描页回归代号 Harbor OCR checkpoint' })
        : intent ? intentResponse() : '{"web":"none","attachment":false,"clarify":false,"links":[],"topic":""}';
      return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    }
    if (request.stream && !tools) {
      const evidence = request.messages.flatMap(({ content }: { content: string }) => {
        if (typeof content !== 'string' || !content.startsWith('Attachment excerpts')) return [];
        return JSON.parse(content.slice(content.indexOf('\n') + 1)) as { url: string; page?: number; text: string }[];
      }).find(({ text }: { text: string }) => text.includes('Harbor OCR checkpoint'));
      const wide = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(9);
      const texts = hasWebSources ? ['联网回答'] : [
        '## 文件性质\n\n这是一份**图稿的字号与尺寸校对预览**。\n\n## 能读到的规格\n\n',
        '- 图题 · **Figure 1 · Method overview**\n- 成品宽度 · **184.70 mm**\n- 字号规范 · **Arial 9 pt**\n\n',
        '| 规格 | 示例 | 备注 |\n| --- | --- | --- |\n| 正文参照 | 9.96 pt | ' + wide + ' |\n\n',
        '```text\n' + wide + '\n```\n\n<script>hidden-script</script>\n\n[无效协议](javascript:bad)\n\n' +
          (evidence ? '[OCR 来源 ' + (evidence.page ?? '图片') + '](' + evidence.url + ')' : ''),
      ];
      return streamSSE(c, async (stream) => {
        const send = (delta: object, finish_reason: string | null = null) =>
          stream.writeSSE({ data: JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) });
        await send({ reasoning_content: 'mock-private-reasoning' });
        await delay(250);
        if (request.thinking?.type === 'enabled') {
          await send({ reasoning_summary: '已核对可用的附件信息。\n\n' + wide.repeat(3) + '。摘要结束。' });
          await send({ reasoning_status: 'in_progress' });
          await delay(800);
        }
        for (const content of texts) {
          await send({ content });
          await delay(450);
        }
        await send({}, 'stop');
        if (request.stream_options?.include_usage) {
          await stream.writeSSE({ data: JSON.stringify({ ...base, choices: [],
            usage: { prompt_tokens: 412, completion_tokens: 34, total_tokens: 446, prompt_cache_hit_tokens: 320, prompt_cache_miss_tokens: 92 } }) });
        }
        await stream.writeSSE({ data: '[DONE]' });
      });
    }
  }
  if (intent) {
    if (intent.scheduleDraft === true && intent.question.startsWith('定时草稿验收：')) {
      const content = JSON.stringify({ name: '检查订单', instruction: '检查订单',
        schedule: { type: 'calendar', timeZone: 'Asia/Shanghai', frequency: 'daily', times: [{ time: '09:00' }] } });
      return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    }
    return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content: intentResponse() }, finish_reason: 'stop' }] });
  }
  if (!request.stream && typeof system === 'string' && (system.includes('deterministic tabular data architect') || system.includes('Repair the provided MappingSpec'))) {
    const input = JSON.parse(latest);
    if (input.request?.startsWith('table-transform-fixture ')) {
      const mode = input.request.split(' ')[1];
      const repairing = system.includes('Repair the provided MappingSpec');
      const wrongColumn = mode === 'repair' && !repairing;
      if (mode === 'late') await delay(92_000);
      if (mode === 'timeout') await delay(3_000);
      if (mode === 'upstream502') return c.json({ error: { message: 'fixture upstream error' } }, 502);
      const sources = input.inspectedFiles.filter((file: { kind: string }) => file.kind === 'csv')
        .map((file: { name: string; fileId: string }, index: number) => ({
          alias: 'orders' + (index + 1), kind: 'csv', file_id: file.fileId, string_columns: ['ID'],
        }));
      const template = input.inspectedFiles.find((file: { kind: string }) => file.kind === 'xlsx');
      const multiple = sources.length > 1;
      const table = multiple ? 'combined' : 'orders1';
      const content = JSON.stringify({ summary: '按订单编号与金额填入模板', outputFilename: '订单结果.xlsx',
        mappingSpec: {
          sources,
          pipeline: multiple ? [{ op: 'union', output: table, params: { sources: sources.map((source: { alias: string }) => source.alias) } }] : [],
          target: { template_file_id: template.fileId, regions: [{
            sheet: 'Orders', source_table: table, start_row: 2, preserve_formula_columns: ['C'],
            column_mappings: [
              { target_col: 'A', from_col: 'ID', required: true },
              { target_col: 'B', from_col: wrongColumn ? 'Incorrect Amount' : 'Amount', target_type: 'decimal', scale: 2, required: true },
            ],
          }] },
          checks: { sum_reconciliations: [{
            source: table, source_col: 'Amount', target_sheet: 'Orders', target_col: 'B', target_total_cell: 'B3',
          }] },
        },
      });
      return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    }
  }
  if (request.stream && latest.startsWith('turn-timeout-fixture ')) await delay(6_000);
  if (request.stream && typeof system === 'string' && system.includes('你负责和用户一起编写一个可重复使用的对话技能')) {
    const skillName = /技能名称：(周报整理 [a-f0-9]{8})/.exec(latest)?.[1] ?? '周报整理';
    parts.splice(0, parts.length, JSON.stringify({
      name: skillName, description: '从输入中提取成果和计划', inputHint: '提供本周的工作记录', instructions: '先列成果，再列计划。',
    }));
  }
  if (request.stream && typeof system === 'string' && system.includes('The current user opted into a custom skill.')) {
    const task = JSON.parse(latest);
    parts.splice(0, parts.length, task.skillInstructions === '先列成果，再列计划。' ? '成果与计划已整理' : '缺少技能执行说明');
  }
  if (request.stream && latest.startsWith('snapshot ')) {
    parts.splice(0, parts.length, snapshotAnswer(latest, request.messages));
  }
  if (request.stream && typeof system === 'string' && system.includes('The user requested a downloadable file.')) {
    if (system.includes('Emit only JSON:')) {
      parts.splice(0, parts.length, JSON.stringify({ title: '中文经营简报', sheets: [{ name: '销售', headers: ['商品', '销量', '编号'],
        rows: [[{ text: '茶叶' }, { number: 42 }, { text: '=1+1' }]] }] }));
    } else {
      const preface = system.includes('The application will render your response and attach the downloadable file') &&
        system.includes('Start directly with the document content') ? '' : '我不能直接生成可下载的文件。\n\n';
      parts.splice(0, parts.length, preface + '# 中文经营简报\n\n| 商品 | 销量 |\n| --- | ---: |\n| 茶叶 | 42 |');
      if (latest.includes('export-invalid-content')) {
        parts.push('\n\n<span>保留这段已完成的正文</span>');
      }
      if (latest === '生成 10000 字的小说') {
        const paragraph = '她在旧车站等到天亮，手里仍攥着一张写错了日期的车票。'.repeat(5);
        parts.splice(0, parts.length,
          '# 旧车站\n\n' + (paragraph + '\n\n').repeat(40),
          (paragraph + '\n\n').repeat(40) + '天亮后，她终于等到了第一班列车。');
      }
      if (latest === '给上一版报告补一节风险分析，再更新一下。' &&
          request.messages.slice(1, -1).some(({ role, content }: { role: string; content: string }) =>
            role === 'assistant' && content.includes('| 茶叶 | 42 |'))) {
        parts.push('\n\n## 风险分析\n\n需复核来源覆盖范围。');
      }
      if (system.includes('File description: ') && latest !== 'export without description') {
        const description = latest === '生成 10000 字的小说'
          ? '《旧车站》从一张写错日期的车票讲起。一名旅人在空荡的车站等待天亮，试图弄清这张车票会把她带往何处。'
          : '简报汇总了茶叶销量，包含商品和销量明细表。';
        parts[0] = 'File description: ' + description + '\n\n' + parts[0];
      }
    }
  }
  if (request.stream && latest.startsWith('workspace-title ')) {
    const hasDocument = request.messages.some((message: { role: string; content: string }) =>
      message.role === 'user' && message.content.includes('待发送.txt') && message.content.includes('附件回归代号'));
    if (hasDocument) parts.push(' | 附件回归代号');
  }
  if (request.stream && latest.startsWith('document-context ')) {
    const hasDocument = request.messages.some((message: { role: string; content: string }) =>
      message.role === 'user' && message.content.includes('p3-1') && message.content.includes('Harbor checkpoint'));
    parts.push(hasDocument ? ' | Harbor checkpoint' : ' | Missing PDF excerpts');
  }
  if (!request.stream && typeof system === 'string' && system.startsWith(followUpPromptPrefix)) {
    if (request.tools?.length) return c.body(null, 400);
    const { question, answer } = JSON.parse(latest);
    if (typeof question !== 'string' || typeof answer !== 'string' || !answer.includes('complete')) return c.body(null, 400);
    await delay(600);
    if (question === '推荐追问供应商出错') return c.body(null, 502);
    const content = question === '推荐追问输出错误' ? 'invalid JSON'
      : JSON.stringify({ questions: [...fixtureFollowUps, fixtureFollowUps[0], 'https://example.com'] });
    return c.json({ ...base, object: 'chat.completion', choices: [{
      index: 0, message: { role: 'assistant', content }, finish_reason: 'stop',
    }] });
  }
  if (!request.stream && typeof system === 'string' && system.includes('拟写一个简短')) {
    if (latest.startsWith('workspace-title ')) await delay(2500);
    const titleMarker = /workspace-title ([a-f0-9]+)/.exec(latest)?.[1];
    const content = titleMarker ? (latest.includes('历史摘要') ? '摘要参考标题 ' : '自动参考标题 ') + titleMarker : latest;
    return c.json({ ...base, object: 'chat.completion', choices: [{
      index: 0, message: { role: 'assistant', content }, finish_reason: 'stop',
    }] });
  }
  if (Array.isArray(request.tools)) {
    const canSearch = request.tools.some((tool: { type: string }) => tool.type === 'deepseek_web_search');
    const canRead = request.tools.some((tool: { type: string }) => tool.type === 'deepseek_read_url');
    const execution = request.model === 'deepseek-v4-pro';
    const link = latest.includes('https://example.com/read');
    if (provider !== 'a' || (execution ? (link ? !canRead || canSearch : !canSearch || canRead)
      : !canSearch || !canRead || request.thinking?.type !== 'disabled')) {
      return c.json({ error: { message: 'Invalid mock web tool combination' } }, 400);
    }
    const url = link ? 'https://example.com/read' : 'https://example.com/search';
    const title = link ? '链接读取来源' : '网页搜索来源';
    const call = { id: 'srvtoolu_mock', type: link ? 'deepseek_read_url' : 'deepseek_web_search',
      action: { type: link ? 'read_link' : 'search' } };
    const completed = { ...call, status: 'completed', ...(link ? { page: { url, title } } : { sources: [{ url, title }] }) };
    return streamSSE(c, async (stream) => {
      const send = (choice: object) => stream.writeSSE({ data: JSON.stringify({ ...base, choices: [choice] }) });
      await send({ delta: {}, server_tool_event: { type: 'call_started', call } });
      await send({ delta: {}, server_tool_event: { type: 'call_completed', call: completed } });
      await send({ delta: { content: '联网回答。' } });
      await send({ finish_reason: 'stop', delta: { server_tool_calls: [{ calls: [completed] }],
        annotations: [{ type: 'url_citation', url_citation: { url, title, start_index: 0, end_index: 4 } }] } });
      await stream.writeSSE({ data: '[DONE]' });
    });
  }
  if (typeof request.model === 'string' && request.model.startsWith('context-')) {
    const question = request.messages.at(-1).content as string;
    if (question.startsWith('context-hold ')) {
      const gate = Promise.withResolvers<void>();
      releaseContext = gate.resolve;
      const timeout = setTimeout(gate.resolve, 15_000);
      await gate.promise;
      clearTimeout(timeout);
      releaseContext = undefined;
    }
    if (!request.stream) {
      const { previousSummary, transcript } = JSON.parse(question);
      if (JSON.stringify(transcript).includes('context-summary-failure')) return c.json({ error: { message: 'Mock failure' } }, 500);
      const facts: string[] = previousSummary?.facts ?? [];
      if (JSON.stringify(transcript).includes('orchid-73') && !facts.includes('orchid-73')) facts.push('orchid-73');
      const content = JSON.stringify({ goals: [], constraints: [], facts, decisions: [], todos: [] });
      return c.json({ ...base, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] });
    }
    if (request.model === 'context-minimum') {
      return c.json({ error: { message: 'Input must have at least 301 countable tokens' } }, 400);
    }
    const content = request.messages.some((m: { content: string }) => m.content.includes('orchid-73'))
      ? 'The answer is orchid-73.' : 'Context reply.';
    return streamSSE(c, async (stream) => {
      await stream.writeSSE({ data: JSON.stringify({ ...base, choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }] }) });
      await stream.writeSSE({ data: '[DONE]' });
    });
  }
  if (!request.stream) return c.json({ ...base, object: 'chat.completion', choices: [{
    index: 0, message: { role: 'assistant', content: parts.join('') }, finish_reason: 'stop',
  }] });

  return streamSSE(c, async (stream) => {
    const stop = new AbortController();
    stream.onAbort(() => stop.abort());
    try {
      for (const [index, content] of parts.entries()) {
        if (index) await delay(1500, undefined, { signal: stop.signal });
        await stream.writeSSE({ data: JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [{
          index: 0, delta: { content }, finish_reason: index === parts.length - 1 ? 'stop' : null,
        }] }) });
      }
      if (localFixture && request.stream_options?.include_usage) {
        await stream.writeSSE({ data: JSON.stringify({ ...base, choices: [],
          usage: { prompt_tokens: 72, completion_tokens: 21, total_tokens: 93 } }) });
      }
      await stream.writeSSE({ data: '[DONE]' });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
    }
  });
});

serve({ fetch: app.fetch, hostname: '127.0.0.1', port });
