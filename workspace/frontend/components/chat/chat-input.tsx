'use client';

import * as React from 'react';
import { ArrowUp, Mic, Square } from 'lucide-react';
import { toast } from 'sonner';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from '@/components/ui/input-group';
import { Kbd } from '@/components/ui/kbd';
import { cn } from '@/lib/utils';
import { isLauncherView } from '@/lib/desktop-handoff';
import { desktopHost } from '@/lib/desktop-host';
import type { WorkspaceAgent, KnowledgeEntry } from '@/lib/types';
import { useT } from '@/lib/i18n';
import { extractMentionedAgents, extractMentionedHumans } from '@/lib/people-mentions';
import { humanMentionDisplay, editHumanMentionDraft, updateHumanMentionDraft } from './composer-human-mentions';
import { ComposerAddMenu } from './composer-add-menu';
import { ComposerAttachments } from './composer-attachments';
import { ComposerMentionMenu } from './composer-mention-menu';
import { pasteLongTextAsFile } from './composer-long-text';
import { subscribeComposerAttach } from './composer-prefill';
import { FILE_ACCEPT, useComposerFiles, type PendingFile } from './use-composer-files';
import { useComposerMentions, type MentionItem } from './use-composer-mentions';
import { useComposerTextarea } from './use-composer-textarea';
import { DictationStatus } from './dictation-status';
import { DictationMeter } from './dictation-meter';
import { useDictation } from '@/lib/voice/use-dictation';
import { glue } from '@/lib/voice/pieces';
import { recentForDictation } from '@/lib/voice/types';
import { useWorkspace } from '@/lib/workspace-context';
import { getActiveLocale } from '@/lib/i18n/active-locale';
import { WithTooltip } from '@/components/ui/with-tooltip';

export type { PendingFile } from './use-composer-files';

interface ChatInputProps {
  conversationId: string | null;
  /** `mentionedHumans` — emails of roster people @mentioned in the text. */
  onSend: (content: string, mentions: string[], files: PendingFile[], mentionedHumans?: string[]) => void;
  disabled?: boolean;
  className?: string;
  agents?: WorkspaceAgent[];
  knowledge?: KnowledgeEntry[];
  draft?: string;
  onDraftChange?: (draft: string) => void;
  onFocusChange?: (focused: boolean) => void;
  /** Auto-focus the textarea when mounted or when this key changes. */
  focusKey?: number;
  onCreateRoutine?: () => void;
  /** v1.1 M5 — one-line note above the input (e.g. "you're adding information"). */
  hint?: string | null;
  /** The thread's messages, for dictation: the last few go to the recogniser as hints for names and terms. */
  threadMessages?: { messageType?: string; senderName: string; content: string }[];
}

export function ChatInput({ conversationId, onSend, disabled, className, agents = [], knowledge = [], draft, onDraftChange, onFocusChange, focusKey, onCreateRoutine, hint, threadMessages }: ChatInputProps) {
  const t = useT();
  const [message, setMessage] = React.useState(draft ?? '');
  const [showMentions, setShowMentions] = React.useState(false);
  const [mentionFilter, setMentionFilter] = React.useState('');
  // -1 until an arrow key picks a row: the highlight then follows what was typed.
  const [mentionIndex, setMentionIndex] = React.useState(-1);
  const [isFocused, setIsFocused] = React.useState(false);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const files = useComposerFiles(conversationId);
  const { addFiles } = files;
  // Annotations from the preview panel arrive here as screenshots to attach.
  React.useEffect(() => subscribeComposerAttach((target, added) => {
    if (target === conversationId) addFiles(added);
  }), [conversationId, addFiles]);
  const mentions = useComposerMentions({ conversationId, agents, knowledge, mentionFilter, showMentions });
  const { mentionPeople, mentionItems } = mentions;
  // A whole agent name typed after @ already says who: Enter sends rather
  // than asking for a pick, wherever in the sentence the @ is.
  const typedAgent = agents.some((a) => a.agentName === mentionFilter);
  const exactIndex = mentionItems.findIndex((item) => item.type === 'agent' && item.agent.agentName === mentionFilter);
  // The list can shrink under the highlight (agents refreshed, filter typed).
  const activeMention = mentionIndex < 0 ? Math.max(0, exactIndex)
    : Math.max(0, Math.min(mentionIndex, mentionItems.length - 1));
  const displayMessage = humanMentionDisplay(message, mentionPeople).text;

  // Sync message state when draft prop changes (thread switch). Note: the draft
  // is controlled and round-trips on every keystroke, so this must NOT reset the
  // height itself — otherwise the box collapses to one row while typing. The
  // layout effect below handles sizing off `message`.
  React.useEffect(() => {
    setMessage(draft ?? '');
  }, [draft]);

  useComposerTextarea(textareaRef, displayMessage, focusKey);

  // Dictation: the microphone beside Send is a switch. What is said is added to the message as text;
  // nothing is sent. The thread's last messages and the thread and agent names go along so the recogniser spells names
  // and terms right.
  const { sessions } = useWorkspace();
  const messageRef = React.useRef(message); messageRef.current = message;
  const threadMessagesRef = React.useRef(threadMessages); threadMessagesRef.current = threadMessages;
  const dictation = useDictation({
    context: () => ({
      tiles: [],
      other_threads: sessions.slice(0, 40).map((s) => ({ id: s.sessionId, title: s.title || '' })).filter((s) => s.title),
      agents: agents.map((a) => a.agentName),
      open_thread: conversationId,
      draft: null,
      ui_language: getActiveLocale().toLowerCase().startsWith('zh') ? 'zh' : 'en',
      dictation: true,
      recent_messages: recentForDictation(threadMessagesRef.current || []),
    }),
    onText: (said) => {
      // Phrases join with a space, except where either side is Chinese, Japanese or Korean text.
      const next = glue(messageRef.current, said);
      messageRef.current = next;
      setMessage(next);
      onDraftChange?.(next);
    },
    onProblem: (problem) => {
      if (problem === 'short') toast(t('dictation.tooShort'));
      else if (problem === 'long') toast(t('dictation.tooLong'));
      else toast.error(t(problem === 'microphone' ? 'dictation.noMicrophone' : 'dictation.noAnswer'));
    },
  });
  const listening = dictation.phase === 'hearing' || dictation.phase === 'starting';
  // The ring around the box follows the voice; the text lands with one sweep, keyed by the result so each plays once.
  const ringRef = React.useRef<HTMLDivElement>(null);
  const dictationPhase = dictation.phase === 'idle' ? undefined : dictation.phase;
  const [arrived, setArrived] = React.useState<number | null>(null);
  const heardAt = dictation.heard?.transcript ? dictation.heard.at : null;
  React.useEffect(() => {
    if (!heardAt) return;
    setArrived(heardAt);
    const timer = setTimeout(() => setArrived(null), 800);
    return () => clearTimeout(timer);
  }, [heardAt]);
  // ⌘D on a Mac, Ctrl+D elsewhere, switches dictation from anywhere on the page: two keys for one hand, and
  // with ⌘/Ctrl held the letter never types into the message box. It takes the browser's "bookmark this
  // page" while the workspace is open. On a Mac, Ctrl+D stays the text field's delete-forward. With several
  // message boxes on the page, one answers: the one with the cursor, else the one in the open dialog, else
  // the first.
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || '');
  const dictationKeys = isMac ? '⌘D' : 'Ctrl+D';
  const dictationOn = dictation.available && !disabled;
  const toggleDictation = dictation.toggle;
  React.useEffect(() => {
    if (!dictationOn) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // The letter by what it types; by its position only when the layout types no Latin letter there.
      const isD = e.key.toLowerCase() === 'd' || (e.code === 'KeyD' && !/^[a-z]$/i.test(e.key));
      const held = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!isD || !held || e.shiftKey || e.altKey) return;
      const mine = textareaRef.current;
      if (!mine) return;
      const boxes = Array.from(document.querySelectorAll<HTMLTextAreaElement>('textarea[data-dictation-box]')).filter((b) => b.offsetParent !== null);
      const dialogs = document.querySelectorAll('[role="dialog"]');
      const dialog = dialogs.length ? dialogs[dialogs.length - 1] : null;
      const chosen = boxes.find((b) => b === document.activeElement) || (dialog && boxes.find((b) => dialog.contains(b))) || boxes[0];
      if (chosen !== mine) return;
      e.preventDefault();
      if (e.repeat) return;
      mine.focus();                              // the text lands here, and Enter sends it
      toggleDictation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [dictationOn, toggleDictation]);

  const agentNames = agents.map((a) => a.agentName);
  const hasContent = !!message.trim() || files.pendingFiles.length > 0;
  const canSend = hasContent && !disabled;

  const handleSend = () => {
    const trimmed = message.trim();
    if (!trimmed && files.pendingFiles.length === 0) return;
    if (disabled) return;
    const mentioned = extractMentionedAgents(trimmed, agentNames);
    const mentionedHumans = extractMentionedHumans(trimmed, mentions.participantEmails, mentions.selfEmail);
    onSend(trimmed, mentioned, files.pendingFiles, mentionedHumans);
    setMessage('');
    onDraftChange?.('');
    files.clearFiles();
    setShowMentions(false);
    // Height resets via the layout effect when `message` becomes ''.
    textareaRef.current?.blur();
  };

  const insertMention = (mentionText: string, displayName = mentionText) => {
    const textarea = textareaRef.current;
    if (!textarea) return;

    const cursorPos = textarea.selectionStart;
    const textBefore = displayMessage.slice(0, cursorPos);

    const atIndex = textBefore.lastIndexOf('@');
    if (atIndex === -1) return;

    const newText = editHumanMentionDraft(message, mentionPeople, atIndex, cursorPos, `@${mentionText} `);
    setMessage(newText);
    onDraftChange?.(newText);
    setShowMentions(false);
    setMentionFilter('');

    setTimeout(() => {
      textarea.focus();
      const newCursorPos = atIndex + displayName.length + 2;
      textarea.setSelectionRange(newCursorPos, newCursorPos);
    }, 0);
  };

  const insertMentionItem = (item: MentionItem) => {
    if (item.type === 'all') {
      insertMention('all');
    } else if (item.type === 'agent') {
      insertMention(item.agent.agentName);
    } else if (item.type === 'person') {
      insertMention(item.person.email, item.person.name);
    } else {
      insertMention(`knowledge:${item.entry.slug}`);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Ignore Enter during IME composition (Chinese, Japanese, Korean input)
    if (e.nativeEvent.isComposing || e.key === 'Process') return;
    // WebKit can report the IME confirmation Enter after compositionend, with only keyCode 229 left.
    if (e.key === 'Enter' && e.nativeEvent.keyCode === 229 && !desktopHost() && !isLauncherView()) return;

    if (showMentions && mentionItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((activeMention + 1) % mentionItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((activeMention - 1 + mentionItems.length) % mentionItems.length);
        return;
      }
      const active = mentionItems[activeMention];
      if (e.key === 'Enter' && !e.shiftKey && typedAgent && (mentionIndex < 0 || (active.type === 'agent' && active.agent.agentName === mentionFilter))) {
        e.preventDefault();
        setShowMentions(false);
        handleSend();
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insertMentionItem(active);
        return;
      }
      if (e.key === 'Escape') {
        setShowMentions(false);
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
      return;
    }

    // Escape blurs the textarea so global shortcuts (1-9, i, etc.) work again.
    if (e.key === 'Escape') {
      e.preventDefault();
      textareaRef.current?.blur();
    }
  };

  // Track the draft (height follows via the layout effect) and detect @mentions.
  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    const nextDraft = updateHumanMentionDraft(message, value, mentionPeople, e.target.selectionStart);
    setMessage(nextDraft);
    onDraftChange?.(nextDraft);

    const textBefore = value.slice(0, e.target.selectionStart);
    // [^\s@] (not \w) so typing a display name like "@小明" keeps the
    // picker open while filtering; the inserted mention is still ASCII.
    const atMatch = textBefore.match(/@([^\s@]*)$/);
    if (atMatch && (agents.length > 1 || knowledge.length > 0 || mentions.team.length > 0)) {
      setMentionFilter(atMatch[1]);
      setMentionIndex(-1);
      setShowMentions(true);
    } else {
      setShowMentions(false);
    }
  };

  const canMention = agents.length > 1 || knowledge.length > 0 || mentions.team.length > 0;

  return (
    <div className={cn('relative', className)} data-tour="composer" {...files.dragHandlers}>
      {showMentions && mentionItems.length > 0 && (
        <ComposerMentionMenu
          offerAll={mentions.offerAll}
          people={mentions.filteredPeople}
          agents={mentions.filteredAgents}
          knowledge={mentions.filteredKnowledge}
          sessions={mentions.sessions}
          activeIndex={activeMention}
          availabilityOf={mentions.availabilityOf}
          onPick={insertMentionItem}
        />
      )}

      <input
        ref={files.fileInputRef}
        type="file"
        multiple
        accept={FILE_ACCEPT}
        onChange={files.handleFileSelect}
        className="hidden"
      />

      {/* shadcn AI Elements Prompt Input: the hint and queued files on top,
          the growing textarea, then a toolbar row with the `+` menu on the
          left and the round send button on the right. */}
      <div ref={ringRef} className="dictation-ring" data-dictation-phase={dictationPhase}>
      <InputGroup
        data-dragging={files.isDragging || undefined}
        className="bg-background data-dragging:border-dashed data-dragging:border-primary data-dragging:bg-primary/5"
      >
        {dictation.phase === 'working' && !message && <div className="dictation-skeleton" aria-hidden><span /><span /></div>}
        {arrived !== null && <div key={arrived} className="dictation-arrive" aria-hidden />}
        {files.isDragging && (
          <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg">
            <span className="text-sm font-medium text-primary">{t('chatInput.dropFilesHere')}</span>
          </div>
        )}
        {hint && (
          <InputGroupAddon align="block-start" className="text-xs font-normal" data-composer-hint>
            {hint}
          </InputGroupAddon>
        )}
        {files.pendingFiles.length > 0 && (
          <InputGroupAddon align="block-start" className="cursor-default select-auto">
            <ComposerAttachments files={files.pendingFiles} onRemove={files.removeFile} />
          </InputGroupAddon>
        )}

        <InputGroupTextarea
          data-dictation-box
          ref={textareaRef}
          value={displayMessage}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          onPaste={(e) => {
            // Images first, as before; then a long text paste becomes a file.
            files.handlePaste(e);
            if (!e.defaultPrevented) pasteLongTextAsFile(e, addFiles);
          }}
          onFocus={() => { setIsFocused(true); onFocusChange?.(true); }}
          onBlur={() => { setIsFocused(false); onFocusChange?.(false); }}
          placeholder={listening ? t(dictation.noSound ? 'dictation.noSound' : 'dictation.listening') : dictation.phase === 'working' ? '' : canMention ? t('chatInput.placeholderWithMentions') : t('chatInput.placeholder')}
          rows={1}
          disabled={disabled}
          data-chat-input
          // Height is set from the content in useComposerTextarea; sizing the
          // field to its content as well made every layout of the page
          // re-measure a pasted document, which froze the window.
          // flex-none: as a growing flex item (the control's default) the box
          // ignored that height and stayed a few lines tall under a long text.
          className="field-sizing-fixed min-h-0 flex-none p-3"
        />

        <InputGroupAddon align="block-end">
          <ComposerAddMenu onPickFile={files.openFilePicker} onCreateRoutine={onCreateRoutine} />

          <div className="ml-auto flex items-center gap-2">
            {/* Keyboard affordance for the global 'type anywhere' shortcut */}
            {dictationPhase ? (
              <DictationMeter phase={dictation.phase} level={dictation.level} ring={ringRef} />
            ) : isFocused ? (
              <Kbd className="hidden sm:inline-flex" title={t('chatInput.escHint')}>esc</Kbd>
            ) : !message ? (
              <Kbd className="hidden sm:inline-flex" title={t('chatInput.typeHint')}>i</Kbd>
            ) : null}

            {/* The press is swallowed so the message box keeps the cursor: the dictated text lands there and Enter sends it. */}
            {dictationOn && (
              <WithTooltip label={t(listening ? 'dictation.stop' : 'dictation.start', { keys: dictationKeys })}>
                <InputGroupButton
                  variant={listening ? 'default' : 'ghost'}
                  size="icon-sm"
                  className="rounded-full"
                  data-dictate
                  aria-label={t(listening ? 'dictation.stop' : 'dictation.start', { keys: dictationKeys })}
                  aria-pressed={listening}
                  onPointerDown={(e) => e.preventDefault()}
                  onClick={dictation.toggle}
                >
                  {listening ? <Square className="fill-current" /> : <Mic />}
                </InputGroupButton>
              </WithTooltip>
            )}

            {/* aria-disabled rather than disabled: a disabled control inside the
                InputGroup dims the whole composer (has-disabled). */}
            <InputGroupButton
              variant="default"
              size="icon-sm"
              className="rounded-full aria-disabled:pointer-events-none aria-disabled:opacity-50"
              onClick={handleSend}
              aria-disabled={!canSend}
              aria-label={t('chatInput.sendMessage')}
            >
              <ArrowUp />
            </InputGroupButton>
          </div>
        </InputGroupAddon>
      </InputGroup>
      </div>
      {dictation.available && <DictationStatus phase={dictation.phase} heard={dictation.heard} noSound={dictation.noSound} />}
    </div>
  );
}
