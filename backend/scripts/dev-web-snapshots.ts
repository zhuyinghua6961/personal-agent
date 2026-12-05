const filler = 'For reproducibility, the team registered the protocol and compared comparable field conditions. ';

function section(title: string, fact: string) {
  return `## ${title}\n\n${fact}\n\n${filler.repeat(8)}`;
}

export const snapshotPages: Record<string, (revision: number) => string> = {
  paper: () => [
    '# IEEE Coastal Forecasting',
    section('Objective', 'The study predicts coastal inundation at six ports.'),
    section('Methods', 'The dataset is HarborBench-42. It contains 18,400 sensor records.'),
    section('Evaluation', 'The holdout period spans 2022 through 2024.'),
    section('Results', 'The model reduced median error by 17 percent.'),
    section('Limitations', 'The results exclude northern winter storms.'),
    '<script>page-script</script>\n\n[unsafe](javascript:bad)\n\n![no](https://example.com/tracker)',
  ].join('\n\n'),
  notice: (revision) => [
    '# Harbor Authority Notice',
    section('Scope', 'This notice concerns pier nine.'),
    section('Schedule', revision === 1 ? 'Access resumes on 12 December.' : 'Access resumes on 19 December.'),
    section('Permit', 'Existing crew permits remain valid.'),
    section('Contact', 'Use the harbor office for operational questions.'),
  ].join('\n\n'),
  delayed: () => '# Delayed Paper\n\nThe dataset is CoastalSet-9.',
};

export function snapshotIntent(question: string, candidates: { id: number; label: string; snapshotKind?: string }[]) {
  const match = /^snapshot (paper|notice|delayed) (open|fact|summary|refresh|supplement)$/.exec(question);
  if (!match) {
    if (question === 'snapshot ambiguous') return { web: 'reuse_snapshot', clarify: true, links: [] };
    return undefined;
  }
  const [, source, action] = match;
  if (action === 'open') return { web: 'search_then_read', topic: 'snapshot ' + source };
  const candidate = candidates.find(({ label, snapshotKind }) => label.endsWith('/snapshot/' + source) && snapshotKind);
  return {
    web: action === 'refresh' ? 'refresh_snapshot' : action === 'supplement' ? 'supplement_snapshot' : 'reuse_snapshot',
    links: candidate ? [candidate.id] : [],
    evidenceQuery: action === 'fact' || action === 'supplement' ? (source === 'notice' ? 'resumes December' : 'dataset benchmark corpus') : '',
  };
}

export function snapshotAnswer(question: string, messages: { content: unknown }[]) {
  type Source = { text: string; citationUrl: string; fetchedAt: string; kind: string };
  const sources: Source[] = messages.flatMap(({ content }) =>
    typeof content === 'string' && content.startsWith('External web sources') ? JSON.parse(content.slice(content.indexOf('\n') + 1)) : []);
  const notes = messages.find(({ content }) => typeof content === 'string' && content.includes('The newest version could not be verified.'));
  if (question === 'snapshot ambiguous') return '你指哪一篇资料？';
  const facts = sources.map(({ text, citationUrl, kind, fetchedAt }) => {
    const evidence = text.match(/HarborBench-42|18,400|six ports|2022 through 2024|17 percent|northern winter storms|CoastalSet-9|pier nine|crew permits|harbor office|(?:12|19) December/g);
    const label = kind === 'page_body' ? '页面正文' : '搜索摘要';
    return `${evidence?.join('，') ?? '数据集无法核实'} [${label}](${citationUrl}) ${fetchedAt}`;
  });
  return (notes ? '最新版本未核实。\n\n' : '') + facts.join('\n\n');
}
