import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent, type FormEventHandler, type ReactNode, type RefObject } from 'react';
import { ArrowUp, Mic, Paperclip, Plug, Plus, RotateCw, Sparkles, Square, Upload, X } from 'lucide-react';
import type { MCPConnection, MCPSelection } from './MCP';
import type { Api, Skill } from './conversations';
import { readSkillCommand, skillCommand, skillNames } from './skillCommand';
import { useSpeechInput } from './useSpeechInput';
import type { useDraftAttachments } from './useDraftAttachments';
import { FileTypeIcon, filePresentation, fileSizeLabel } from './FileTypeIcon';
import type { AttachmentQuota } from './useAttachmentQuota';
import './skills.css';

export function Composer({ composer, prompt, onPromptChange, sending, canSend, onSubmit, drafts, quota, quotaError, refreshQuota, api, onTranscript, usage, skills, onStop, stopping, instructionMode, mcp, children }: {
  composer: RefObject<HTMLTextAreaElement | null>;
  prompt: string;
  onPromptChange: (prompt: string) => void;
  sending: boolean;
  canSend: boolean;
  onSubmit: FormEventHandler<HTMLFormElement>;
  drafts: ReturnType<typeof useDraftAttachments>;
  quota?: AttachmentQuota;
  quotaError?: string;
  refreshQuota: () => void;
  api: Api;
  onTranscript: (text: string) => void;
  usage: ReactNode;
  skills: Skill[];
  onStop?: () => void;
  stopping: boolean;
  instructionMode?: boolean;
  mcp?: { selection: MCPSelection; items: MCPConnection[]; change: (selection: MCPSelection) => void; manage: () => void };
  children: ReactNode;
}) {
  const [popup, setPopup] = useState<'add' | 'skills' | 'slash' | 'mcp'>();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [attachmentNotice, setAttachmentNotice] = useState('');
  const draftSlots = quota ? Math.max(0, quota.remaining - drafts.files.length) : 0;

  function addFiles(files: ArrayLike<File>) {
    if (!quota || files.length > draftSlots) {
      setAttachmentNotice(quota ? `当前还可添加 ${draftSlots} 个待发送附件。` : quotaError || '正在加载附件额度…');
      refreshQuota();
      return;
    }
    setAttachmentNotice('');
    drafts.add(files);
  }
  const dragDepth = useRef(0);
  const form = useRef<HTMLFormElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const mcpButton = useRef<HTMLButtonElement>(null);
  const mcpPicker = useRef<HTMLDivElement>(null);
  const addChoices = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const command = instructionMode ? undefined : readSkillCommand(prompt, skills);
  const activeSkill = command?.skill;
  const picker = useRef<HTMLInputElement>(null);
  const mic = useRef<HTMLButtonElement>(null);
  const stop = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const focusDraft = useRef(false);
  const inVoiceControls = () => [mic.current, stop.current, cancel.current].some((button) => button === document.activeElement);
  const voice = useSpeechInput(api, sending, (text) => {
    focusDraft.current = inVoiceControls();
    onTranscript(text);
  }, (destination) => {
    if (inVoiceControls()) (destination === 'cancel' ? cancel : mic).current?.focus({ preventScroll: true });
  });
  const { phase, message, error } = voice.state;
  const busy = phase !== 'idle';
  const status = {
    idle: message,
    permission: '等待麦克风授权…',
    recording: '正在录音',
    transcribing: '正在转写…',
  }[phase];
  const time = String(Math.floor(voice.seconds / 60)).padStart(2, '0') + ':' + String(voice.seconds % 60).padStart(2, '0');
  useLayoutEffect(() => {
    if (phase === 'recording' && inVoiceControls()) stop.current?.focus({ preventScroll: true });
    if (phase === 'idle' && focusDraft.current && composer.current) {
      focusDraft.current = false;
      const input = composer.current;
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, [composer, phase]);

  const skillPopup = popup === 'slash' || popup === 'skills';
  const matches = skills.filter((skill) =>
    [...skillNames(skill), skill.description].some((text) => text.toLowerCase().includes(query.trim().toLowerCase())));
  const index = Math.min(activeIndex, matches.length - 1);
  const activeOption = index >= 0 ? `composer-skill-${index}` : undefined;

  function openPopup(mode: typeof popup, value = '') {
    setQuery(value);
    setActiveIndex(0);
    setPopup(mode);
    if (mode === 'add') refreshQuota();
  }

  useEffect(() => {
    if (!popup) return;
    const closeOutside = (event: PointerEvent) => {
      if (!form.current?.contains(event.target as Node)) setPopup(undefined);
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, [popup]);

  useLayoutEffect(() => {
    if (popup === 'add') addChoices.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
    if (popup === 'skills') search.current?.focus();
    if (popup === 'mcp') mcpPicker.current?.querySelector<HTMLInputElement>('input:checked')?.focus();
  }, [popup]);

  useLayoutEffect(() => {
    if (skillPopup && activeOption) document.getElementById(activeOption)?.scrollIntoView({ block: 'nearest' });
  }, [skillPopup, activeOption]);

  function chooseSkill(skill: Skill) {
    const name = skills.some((other) => other.id !== skill.id &&
      skillNames(other).some((alias) => alias.toLowerCase() === skill.name.toLowerCase())) ? skill.id : skill.name;
    const prefix = `${skillCommand} ${name} `;
    const request = command ? command.skill ? command.request : '' : prompt.trimStart();
    onPromptChange(prefix + (/^\s*\/\S*$/u.test(request) ? '' : request));
    requestAnimationFrame(() => composer.current?.setSelectionRange(prefix.length, prefix.length));
    setPopup(undefined);
    composer.current?.focus({ preventScroll: true });
  }

  function navigateSkills(event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) {
    if (!skillPopup || event.nativeEvent.isComposing || event.keyCode === 229) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (matches.length) setActiveIndex((index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (matches[index]) chooseSkill(matches[index]);
      return true;
    }
    return false;
  }

  function onDragEnter(event: DragEvent<HTMLFormElement>) {
    if (!event.dataTransfer.types.includes('Files') || sending) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDragging(true);
  }
  function onDragOver(event: DragEvent<HTMLFormElement>) {
    if (!event.dataTransfer.types.includes('Files') || sending) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  }
  function onDragLeave(event: DragEvent<HTMLFormElement>) {
    if (!event.dataTransfer.types.includes('Files')) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragging(false);
  }
  function onDrop(event: DragEvent<HTMLFormElement>) {
    if (!event.dataTransfer.files?.length) return;
    event.preventDefault();
    dragDepth.current = 0;
    setDragging(false);
    if (!sending) addFiles(event.dataTransfer.files);
  }

  return (
    <div className="composer-area">
      <form ref={form} className="composer" data-dragging={dragging || undefined}
        onDragEnter={onDragEnter} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}
        onSubmit={(event) => {
          if (busy) event.preventDefault();
          else { setPopup(undefined); onSubmit(event); }
        }} onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node)) setPopup(undefined);
        }} onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (popup) {
            event.preventDefault();
            (popup === 'slash' ? composer : popup === 'mcp' ? mcpButton : add).current?.focus();
            setPopup(undefined);
          } else if (busy) {
            event.preventDefault();
            voice.cancel();
          }
        }}>
        {dragging && <div className="composer-drop-hint" role="status">
          <Upload size={16} aria-hidden="true" /><span>松开即可添加附件</span>
        </div>}
        {popup === 'add' && !sending && <div ref={addChoices} id="composer-add-options" className="composer-popover composer-add-options" role="group" aria-label="添加内容">
          <button type="button" disabled={draftSlots === 0} onClick={() => {
            add.current?.focus();
            setPopup(undefined);
            picker.current?.click();
          }}><Paperclip size={16} aria-hidden="true" /> 添加文件</button>
          <p className="muted composer-quota" role={quotaError ? 'alert' : 'status'}>
            {quota ? `会话上限 ${quota.limit} 个，剩余 ${quota.remaining} 个` : quotaError || '正在加载附件额度…'}
          </p>
          <button type="button" onClick={() => openPopup('skills')}><Sparkles size={16} aria-hidden="true" /> 添加技能</button>
        </div>}
        {popup === 'mcp' && mcp && !sending && <div ref={mcpPicker} id="composer-mcp-options" className="composer-popover composer-skill-picker composer-mcp-picker" role="group" aria-label="本轮 MCP">
          {(['auto', 'manual', 'off'] as const).map((mode) => <label className="mcp-check" key={mode}>
            <input type="radio" name="mcp-mode" checked={mcp.selection.mode === mode}
              onChange={() => mcp.change({ mode, ids: mcp.selection.ids })} />
            <span>{{ auto: '自动匹配', manual: '手动选择', off: '本轮关闭' }[mode]}</span>
          </label>)}
          {mcp.selection.mode === 'manual' && (mcp.items.some(({ enabled }) => enabled) ?
            mcp.items.filter(({ enabled }) => enabled).map((item) => <label className="mcp-check" key={item.id}>
              <input type="checkbox" checked={mcp.selection.ids.includes(item.id)}
                disabled={!mcp.selection.ids.includes(item.id) && (mcp.selection.ids.length >= 3 ||
                  mcp.items.filter(({ id }) => mcp.selection.ids.includes(id)).reduce((sum, { tools }) => sum + tools.length, item.tools.length) > 12)}
                onChange={(event) => mcp.change({ mode: 'manual', ids: event.target.checked ?
                  [...mcp.selection.ids, item.id] : mcp.selection.ids.filter((id) => id !== item.id) })} />
              <span>{item.name}{!item.template && <small>调用前确认</small>}</span>
            </label>) : <p className="muted">暂无已启用的连接。</p>)}
          <div className="preferences-actions">
            <button type="button" onClick={() => { mcpButton.current?.focus(); mcp.manage(); setPopup(undefined); }}>管理连接</button>
            <button type="button" className="primary" onClick={() => { setPopup(undefined); mcpButton.current?.focus(); }}>完成</button>
          </div>
        </div>}
        {skillPopup && !sending && <div className="composer-popover composer-skill-picker">
          {popup === 'skills' && <input ref={search} type="search" role="combobox" aria-label="搜索技能" aria-expanded="true"
            aria-controls="composer-skill-options" aria-activedescendant={activeOption} aria-autocomplete="list"
            placeholder="搜索技能" value={query} onChange={(event) => openPopup('skills', event.target.value)}
            onKeyDown={(event) => { if (!navigateSkills(event) && event.key === 'Enter' && !event.nativeEvent.isComposing) event.preventDefault(); }} />}
          <div id="composer-skill-options" className="composer-skill-options" role="listbox" aria-label="可用技能">
            {matches.map((skill, position) => <button key={skill.id} id={`composer-skill-${position}`} type="button"
              role="option" tabIndex={-1} aria-selected={position === index} onPointerDown={(event) => {
                if (event.pointerType === 'mouse') event.preventDefault();
              }} onClick={() => chooseSkill(skill)}>
              <Sparkles size={16} aria-hidden="true" /><span><strong>{skill.name}</strong><small>{skill.description}</small></span>
            </button>)}
          </div>
          {!matches.length && <p role="status">{query ? '没有匹配的技能' : '暂无可用技能，请到技能市场安装或启用。'}</p>}
        </div>}
        {attachmentNotice && <p className="muted composer-quota" role="status">{attachmentNotice}</p>}
        {drafts.files.length > 0 && <ul className="draft-attachments" aria-label="待发送附件">
          {drafts.files.map((draft) => {
            const type = filePresentation(draft.file.name);
            return <li key={draft.key} className="draft-attachment-chip">
              <FileTypeIcon type={type} />
              <div className="draft-attachment-meta">
                <span className="draft-attachment-name" title={draft.file.name}>{draft.file.name}</span>
                {draft.error ? <small className="field-error">{draft.error}</small>
                  : <small className="muted draft-attachment-status"><span>{fileSizeLabel(draft.file.size)}</span><span aria-hidden="true"> · </span><span role="status">{draft.remote ? '待发送' : draft.uploading ? '上传中…' : '等待上传…'}</span></small>}
              </div>
              {draft.error && <button type="button" className="compact-action" disabled={sending} onClick={() => drafts.retry(draft)}>
                <RotateCw size={13} aria-hidden="true" /> 重试上传
              </button>}
              <button type="button" className="icon-button" disabled={sending} aria-label={`移除 ${draft.file.name}`}
                onClick={() => { drafts.remove(draft); setAttachmentNotice(''); }}><X size={15} aria-hidden="true" /></button>
            </li>;
          })}
        </ul>}
        <div className="input-label">
          <label className="visually-hidden" htmlFor="conversation-message">消息</label>
          <textarea ref={composer} id="conversation-message" name="message" autoComplete="off" rows={2} placeholder={instructionMode ? "向主 Agent 补充本轮指令…" : "向 Personal Agent 提问，输入 / 调用技能，或拖入文件…"} value={prompt} readOnly={sending}
            aria-controls={popup === 'slash' ? 'composer-skill-options' : undefined}
            aria-activedescendant={popup === 'slash' ? activeOption : undefined}
            onFocus={() => { if (!instructionMode && prompt === skillCommand + ' ') openPopup('slash'); }}
            onChange={(event) => {
              const { value } = event.target;
              onPromptChange(value);
              if (instructionMode) return;
              const next = readSkillCommand(value, skills);
              if (next && (!next.skill || !next.request)) {
                openPopup('slash', next.request);
              } else if (['/', '/s', '/sk', '/ski', '/skil', '/skill'].includes(value.trimStart())) {
                openPopup('slash');
              } else if (popup === 'slash') setPopup(undefined);
            }}
            onPaste={(event) => {
              if (instructionMode) return;
              const images = [...event.clipboardData.files].filter(({ type }) => /^image\/(png|jpeg|webp|gif)$/.test(type));
              if (!sending && images.length) {
                if (!event.clipboardData.getData('text/plain')) event.preventDefault();
                addFiles(images);
              }
            }}
            onKeyDown={(event) => {
              if (!instructionMode && popup === 'slash' && navigateSkills(event)) return;
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return;
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }} />
        </div>
        {activeSkill && <div className="composer-skill-selection">
          <span className="skill-pill"><Sparkles size={14} aria-hidden="true" />{activeSkill.name}</span>
          <span>{activeSkill.inputHint}</span>
          <button type="button" className="icon-button" disabled={sending} aria-label={'移除技能 ' + activeSkill.name}
            onClick={() => { onPromptChange(command.request); composer.current?.focus(); }}><X size={15} aria-hidden="true" /></button>
        </div>}
        <div className="composer-voice" data-phase={phase} data-error={!!error} data-visible={!!status}>
          <span className="composer-voice-status" role="status">{!error && status}</span>
          <span className="composer-voice-error" role="alert">{error && status}</span>
          {phase === 'recording' && <span className="composer-voice-time" aria-hidden="true">{time}</span>}
          <div className="composer-voice-actions" hidden={!busy}>
            <button ref={stop} type="button" hidden={phase !== 'recording'} onClick={voice.finish}>
              <Square size={13} aria-hidden="true" /> 结束
            </button>
            <button ref={cancel} type="button" onClick={voice.cancel}><X size={13} aria-hidden="true" /> 取消</button>
          </div>
        </div>
        <div className="composer-actions">
          <input ref={picker} type="file" multiple hidden aria-label="选择附件" onChange={(event) => {
            if (event.target.files?.length) addFiles(event.target.files);
            event.target.value = '';
          }} />
          <button ref={add} type="button" className="icon-button add-attachment" disabled={sending || instructionMode}
            aria-label="添加内容" title="添加内容" aria-expanded={popup === 'add' || popup === 'skills'}
            aria-controls={popup === 'add' ? 'composer-add-options' : popup === 'skills' ? 'composer-skill-options' : undefined}
            onClick={() => openPopup(popup === 'add' || popup === 'skills' ? undefined : 'add')}><Plus size={18} aria-hidden="true" /></button>
          {mcp && <button ref={mcpButton} type="button" className="icon-button add-attachment" disabled={sending}
            aria-label={'本轮 MCP · ' + ({ auto: '自动匹配', manual: '手动选择', off: '关闭' }[mcp.selection.mode])}
            title="本轮 MCP" aria-expanded={popup === 'mcp'} aria-controls={popup === 'mcp' ? 'composer-mcp-options' : undefined}
            onClick={() => setPopup(popup === 'mcp' ? undefined : 'mcp')}><Plug size={16} aria-hidden="true" /></button>}

          {children}
          <div className="composer-submit-actions">
            <button ref={mic} type="button" className="icon-button composer-mic" aria-label="语音输入"
              title="语音输入" aria-disabled={busy || sending} data-active={busy}
              onClick={() => { if (!busy && !sending) void voice.start(); }}><Mic size={17} aria-hidden="true" /></button>
            {usage}
            {onStop && <button type="button" className={instructionMode ? 'icon-button' : 'primary send'} disabled={stopping} aria-label="停止生成" onClick={onStop}>
              <Square size={14} aria-hidden="true" />{!instructionMode && <span>{stopping ? '正在停止…' : '停止'}</span>}
            </button>}
            {(!onStop || instructionMode) && <button className="primary send" disabled={!canSend || busy} aria-label={instructionMode ? '发送本轮指令' : '发送'}>
              <ArrowUp size={16} aria-hidden="true" /><span>{sending ? '正在发送…' : instructionMode ? '补充指令' : '发送'}</span>
            </button>}
          </div>
        </div>
      </form>
    </div>
  );
}
