import { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { Api } from './conversations';
import { readerError } from './fileReaderTypes';

type Window = { sheet: string; row: number; column: number };
type WorkbookWindow = Window & { sheets: string[]; values: string[][]; hasRows: boolean; columns: number };
type Cell = { formula?: string; cached: boolean };
const firstWindow: Window = { sheet: '', row: 1, column: 1 };
const rowCount = 40;
const columnCount = 12;

function columnName(number: number) {
  let label = '';
  while (number > 0) {
    number -= 1;
    label = String.fromCharCode(65 + number % 26) + label;
    number = Math.floor(number / 26);
  }
  return label;
}

function query({ sheet, row, column }: Window) {
  return new URLSearchParams({ sheet, row: String(row), column: String(column) });
}

export default function WorkbookReader({ url, api, onError }: {
  url: string; api: Api; onError: (message: string) => void;
}) {
  const [position, setPosition] = useState(firstWindow);
  const [data, setData] = useState<WorkbookWindow>();
  const [selected, setSelected] = useState<{ address: string; value: string }>();
  const [formula, setFormula] = useState<Cell>();
  const [formulaError, setFormulaError] = useState('');
  const [windowError, setWindowError] = useState('');
  const grid = useRef<HTMLDivElement>(null);
  const initialLoad = useRef(true);
  const pending = !data || (position.sheet && position.sheet !== data.sheet) ||
    position.row !== data.row || position.column !== data.column;

  useEffect(() => {
    const controller = new AbortController();
    void api<WorkbookWindow>(url + '?' + query(position), { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      initialLoad.current = false;
      setData(result);
      grid.current?.scrollTo({ top: 0, left: 0 });
    }).catch((error) => {
      if (controller.signal.aborted) return;
      if (initialLoad.current) onError(readerError(error));
      else setWindowError(readerError(error));
    });
    return () => controller.abort();
  }, [api, onError, position, url]);

  useEffect(() => {
    if (!selected || !data || pending) return;
    const controller = new AbortController();
    const params = query(data);
    params.set('cell', selected.address);
    void api<{ cell?: Cell }>(url + '?' + params, { signal: controller.signal }).then(({ cell }) => {
      if (!controller.signal.aborted) setFormula(cell);
    }).catch(() => {
      if (!controller.signal.aborted) setFormulaError('无法加载公式。');
    });
    return () => controller.abort();
  }, [api, data, pending, selected, url]);

  function navigate(next: Window) {
    setSelected(undefined);
    setFormula(undefined);
    setFormulaError('');
    setWindowError('');
    setPosition(next);
  }

  if (!data) return <div className="file-reader-state" role="status">正在加载工作簿…</div>;

  const columns = Array.from({ length: Math.min(columnCount, data.columns - data.column + 1) },
    (_, index) => columnName(data.column + index));
  const nextRows = data.hasRows && data.row + rowCount <= 1048576;
  const nextColumns = data.column + columnCount <= data.columns;
  return <div className="file-reader-workbook" aria-busy={!!pending && !windowError}>
    <div className="file-reader-formula" aria-live="polite">
      <strong>{selected?.address ?? '—'}</strong>
      <i aria-hidden="true">ƒx</i>
      <span>{formulaError || (formula?.formula ? '=' + formula.formula : selected?.value || '')}
        {formula?.formula && !formula.cached && <small>文件未保存公式结果</small>}
      </span>
    </div>
    {windowError ? <div className="file-reader-state">
      <p role="alert">{windowError}</p>
      <button type="button" onClick={() => navigate({ ...position })}>重新加载</button>
    </div> : <div className="file-reader-grid" ref={grid} tabIndex={0} aria-label="工作表内容"
      onKeyDown={(event) => {
        const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-cell]');
        if (!button) return;
        const { row, column } = button.dataset;
        const offset = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] }[event.key];
        if (!offset) return;
        const next = grid.current?.querySelector<HTMLButtonElement>(
          `[data-row="${Number(row) + offset[0]}"][data-column="${Number(column) + offset[1]}"]`,
        );
        if (next) {
          event.preventDefault();
          next.focus();
          next.click();
        }
      }}>
      {!data.values.length && <p className="file-reader-empty">这个区域没有单元格内容。</p>}
      <table aria-label={data.sheet}>
        <thead><tr><td />{columns.map((column) => <th key={column} scope="col">{column}</th>)}</tr></thead>
        <tbody>{data.values.map((values, rowIndex) => {
          const row = data.row + rowIndex;
          return <tr key={row}><th scope="row">{row}</th>{columns.map((column, index) => {
            const address = column + row;
            const value = values[index] ?? '';
            return <td key={column}><button type="button" data-cell={address} data-row={row} data-column={index}
              tabIndex={selected ? selected.address === address ? 0 : -1 : rowIndex === 0 && index === 0 ? 0 : -1}
              aria-label={address + ' ' + (value || '空白')} aria-pressed={selected?.address === address}
              title={value || undefined} onClick={() => {
                if (selected?.address === address) return;
                setFormula(undefined);
                setFormulaError('');
                setSelected({ address, value });
              }}>{value}</button></td>;
          })}</tr>;
        })}</tbody>
      </table>
    </div>}
    <div className="file-reader-workbook-nav">
      <div className="file-reader-sheets" role="group" aria-label="工作表">
        {data.sheets.map((sheet) => <button type="button" key={sheet} aria-pressed={data.sheet === sheet}
          onClick={() => { if (sheet !== data.sheet || pending) navigate({ ...firstWindow, sheet }); }}>{sheet}</button>)}
      </div>
      <div className="file-reader-window" role="group" aria-label="表格区域">
        <button type="button" className="icon-button" aria-label="上一组列" title="上一组列" disabled={!!pending || data.column === 1}
          onClick={() => navigate({ ...data, column: data.column - columnCount })}><ChevronLeft size={15} /></button>
        <span>{columns[0]}–{columns.at(-1)}</span>
        <button type="button" className="icon-button" aria-label="下一组列" title="下一组列" disabled={!!pending || !nextColumns}
          onClick={() => navigate({ ...data, column: data.column + columnCount })}><ChevronRight size={15} /></button>
        <button type="button" className="icon-button" aria-label="上一组行" title="上一组行" disabled={!!pending || data.row === 1}
          onClick={() => navigate({ ...data, row: data.row - rowCount })}><ChevronLeft size={15} /></button>
        <span>{data.row}–{Math.max(data.row, data.row + data.values.length - 1)} 行</span>
        <button type="button" className="icon-button" aria-label="下一组行" title="下一组行" disabled={!!pending || !nextRows}
          onClick={() => navigate({ ...data, row: data.row + rowCount })}><ChevronRight size={15} /></button>
      </div>
    </div>
    {!!pending && !windowError && <span className="visually-hidden" role="status">正在加载表格区域…</span>}
  </div>;
}
