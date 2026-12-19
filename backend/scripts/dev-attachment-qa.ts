const quotaRecall = /^qa-quota-(file|image) (\d+) (\d+) /;

type IntentInput = {
  question: string;
  referenceTime?: string;
  sessionFiles?: { id: number; ordinal: number }[];
  date: string;
  attachments?: { name: string; kind: string; tables?: { sheet?: string; first: number; last: number; header: string[] }[] }[];
};

export function attachmentQAPlan(input: IntentInput) {
  const { question, date, referenceTime, attachments = [] } = input;
  if (!question.startsWith('qa-')) return;
  const ids = (name: string) => attachments.findIndex((file) => file.name === name) + 1;
  const plan = { web: 'none', clarify: false, attachment: attachments.length > 0, links: [], topic: '',
    vision: [] as { file: number; page: number; mode: string; ocr: boolean }[],
    tools: [] as { name: string; args: object }[] };
  const quota = quotaRecall.exec(question);
  if (quota) {
    const [, kind, candidateCount, ordinal] = quota;
    const historical = input.sessionFiles ?? [];
    const target = historical.find((file) => file.ordinal === Number(ordinal));
    if (!target || historical.length !== Number(candidateCount) || attachments.length !== historical.length) {
      throw new Error('Quota recall did not send every retained upload');
    }
    if (kind === 'image') plan.vision.push({ file: target.id, page: 0, mode: 'inspect', ocr: false });
    return { ...plan, attachmentIds: [target.id] };
  }
  if (question.startsWith('qa-screen')) plan.vision.push({ file: ids('error.png') || 1, page: 0, mode: 'inspect', ocr: true });
  if (question.startsWith('qa-slide')) plan.vision.push({
    file: ids('orders.pptx'), page: 7, mode: question.startsWith('qa-slide-layout') ? 'inspect' : 'chart', ocr: false,
  });
  if (question.startsWith('qa-reconcile')) {
    const left = attachments.find(({ name }) => name === 'orders.xlsx')?.tables?.find(({ sheet }) => sheet === 'Orders');
    const right = attachments.find(({ name }) => name === 'settled.csv')?.tables?.[0];
    if (!left?.header.includes('B=Amount CNY') || !right?.header.includes('Amount CNY=Amount CNY')) throw new Error('Missing structured table metadata');
    plan.tools.push({ name: 'table_reconcile', args: {
      left: { file: ids('orders.xlsx'), sheet: left.sheet, start: left.first + 1, end: left.last },
      right: { file: ids('settled.csv'), start: right.first, end: right.last },
      leftKey: 'A', rightKey: 'Order', leftAmount: 'B', rightAmount: 'Amount CNY',
    } });
  }
  if (question.startsWith('qa-math')) plan.tools.push(
    { name: 'calculator', args: { expression: '199.90 * 3 * 0.85', scale: 2 } },
    { name: 'timezone_convert', args: { date: '2027-01-05', time: '09:00', from: 'America/New_York', to: 'Asia/Shanghai' } },
  );
  if (question.startsWith('qa-today') && referenceTime?.startsWith('2027-01-05T02:15:00+08:00') && date === '2027-01-05') {
    plan.tools.push({ name: 'date_add', args: { date: 'today', days: 1 } });
  }
  if (question.startsWith('qa-clarify')) plan.clarify = true;
  if (question.startsWith('qa-dst')) plan.tools.push({ name: 'timezone_convert', args: {
    date: '2027-11-07', time: '01:30', from: 'America/New_York', to: 'Asia/Shanghai',
  } });
  return plan;
}

type Evidence = { file: string; url: string; text: string; page?: number; observation?: string;
  sourceData?: Evidence[] };

export function attachmentQAAnswer(question: string, messages: { content: unknown }[]) {
  const parse = <T,>(prefix: string): T[] => messages.flatMap(({ content }) =>
    typeof content === 'string' && content.startsWith(prefix) ? JSON.parse(content.slice(content.indexOf('\n') + 1)) as T[] : []);
  const excerpts = parse<Evidence>('Attachment excerpts');
  const visual = parse<Evidence>('Visual observations');
  const tools = parse<{ name: string; status: string; result?: Record<string, any>; error?: string }>('Actual tool results');
  const link = (name: string, url: string) => `[${name}](${url})`;
  if (question.startsWith('qa-quota-stage ')) return '附件已登记。';
  const quota = quotaRecall.exec(question);
  if (quota?.[1] === 'file') {
    const name = quota[3] === '2' ? 'old-note.txt' : 'later-note.txt';
    const evidence = excerpts.find(({ file, text }) => file === name && /quota-checkpoint-[A-Z]+/.test(text));
    if (evidence) return link(evidence.text.match(/quota-checkpoint-[A-Z]+/)![0], evidence.url);
  }
  if (quota?.[1] === 'image') {
    const name = quota[3] === '3' ? 'old-screen.png' : 'later-screen.png';
    const evidence = visual.find(({ file, observation }) => file === name && observation?.includes('左下方'));
    if (evidence) return link(evidence.observation!, evidence.url);
  }
  if (question.startsWith('qa-word')) {
    const old = excerpts.find(({ file, text }) => file === 'refund-old.docx' && text.includes('within 14 days'));
    const next = excerpts.find(({ file, text }) => file === 'refund-new.docx' && text.includes('within 30 days'));
    if (old && next) return `退款期限从 ${link('旧版 14 天', old.url)} 延长至 ${link('新版 30 天', next.url)}。`;
  }
  if (question.startsWith('qa-screen')) {
    const text = excerpts.find(({ text }) => text.includes('E-4017'));
    const observation = visual.find(({ observation }) => observation?.includes('左下方'));
    if (text && observation) return `${observation.observation}错误码是 ${link('E-4017', text.url)}。`;
  }
  if (question.startsWith('qa-slide-layout')) {
    const evidence = visual.find(({ observation }) => observation?.includes('居中'));
    if (evidence) return evidence.observation + ' ' + link('第 7 页', evidence.url);
  } else if (question.startsWith('qa-slide')) {
    const entry = visual.find(({ page }) => page === 7);
    const title = entry?.sourceData?.find(({ text }) => text.includes('Orders rose every month'));
    const data = entry?.sourceData?.find(({ text }) => text.includes('February | 18') && text.includes('March | 13'));
    if (title && data) return `二月 18、三月 13，逐月增长的说法不成立。${link('第 7 页', title.url)} ${link('图表数据', data.url)}`;
  }
  if (question.startsWith('qa-reconcile')) {
    const result = tools.find(({ name }) => name === 'table_reconcile')?.result;
    const delta = result?.orders?.find(({ key }: { key: string }) => key === 'A-01');
    if (delta) return [
      `A-01 差额 ${delta.difference} 元。`,
      ...delta.left.sources.map(({ amountUrl }: { amountUrl: string }, i: number) => link('Excel 金额 ' + (i + 1), amountUrl)),
      link('CSV 金额', delta.right.sources[0].amountUrl),
      `重复键 ${result?.leftIssues.counts.duplicateKeys}，空值 ${result?.leftIssues.counts.blank}，无效数字 ${result?.leftIssues.counts.invalidNumber}，缺少保存结果 ${result?.leftIssues.counts.missingFormulaResult}。`,
    ].join(' ');
  }
  if (question.startsWith('qa-math') && tools.length === 2 && tools.every(({ status }) => status === 'completed')) {
    return `整单金额 ${tools[0].result?.value} 元。北京时间 ${tools[1].result?.target}。`;
  }
  if (question.startsWith('qa-today') && tools[0]?.result) return `明天是 ${tools[0].result.date}。`;
  if (question.startsWith('qa-dst') && tools[0]?.error) return tools[0].error;
  if (question.startsWith('qa-clarify') && messages.some(({ content }) => typeof content === 'string' && content.includes('Turn execution status: clarify'))) {
    return '请确认要比较哪些列，以及两侧金额的币种。';
  }
  return '验收夹具缺少证据。';
}
