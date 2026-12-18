export type TaskRunLocation = { task: string; run: string };

const uuid = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;

export function readTaskRunLocation(): TaskRunLocation | undefined {
  if (location.pathname !== '/') return;
  const params = new URLSearchParams(location.search);
  const task = params.get('task') ?? '';
  const run = params.get('run') ?? '';
  if (uuid.test(task) && uuid.test(run)) return { task: task.toLowerCase(), run: run.toLowerCase() };
}

export function clearTaskRunLocation() {
  const url = new URL(location.href);
  if (!url.searchParams.has('task') && !url.searchParams.has('run')) return;
  url.searchParams.delete('task');
  url.searchParams.delete('run');
  history.replaceState(history.state, '', url);
}
