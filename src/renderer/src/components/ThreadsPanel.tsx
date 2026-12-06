import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { useRtl } from '@/i18n/useDirection';
import { useStore } from '@/store/store';
import { useWorkspaceImage } from '@/hooks/useWorkspaceImage';

// Derive the message shape from the preload-exposed API so the renderer never
// reaches across project boundaries for a type (window.cth is globally typed).
type HiveMessage = Awaited<ReturnType<Window['cth']['hiveInbox']>>[number];

/**
 * Human-readable threaded view of an agent's hive inbox. Groups messages by
 * `conversation`, renders each as a collapsible thread, and lets the human reply
 * inline (sent as the "human" sender via window.cth.hiveSend).
 */
export interface ThreadsPanelProps {
  agentId: string;
}

interface Thread {
  conversation: string;
  subject: string;
  messages: HiveMessage[];
}

/** Image and video paths an agent names in a message body (AEON-3936): each gets a preview control. */
const MEDIA_PATH = /(?:^|\s)((?:~|\.{1,2})?\/?[^\s'"`<>]+\.(?:png|jpe?g|gif|webp|svg|mp4|mov|webm|m4v))(?=[\s,;)]|$)/gi;
function mediaPaths(body: string): string[] {
  return [...new Set([...body.matchAll(MEDIA_PATH)].map((m) => m[1]))];
}

const VIDEO = /\.(?:mp4|mov|webm|m4v)$/i;

/** Where a named file lives, as readBinary's (root, rel): absolute as given, relative against `base` (the
 *  sender's working directory). Null for a path the renderer cannot place (`~`, or no base). */
export function mediaTarget(path: string, base: string | null | undefined): { root: string; rel: string } | null {
  const abs = path.startsWith('/') ? path : base && !path.startsWith('~') ? `${base.replace(/\/+$/, '')}/${path.replace(/^\.\//, '')}` : null;
  if (!abs) return null;
  const cut = abs.lastIndexOf('/');
  return { root: abs.slice(0, cut) || '/', rel: abs.slice(cut + 1) };
}

/** The sender's real file context: its worktree, else its cwd, else (an agent no longer running) its hive folder. */
function senderBase(from: string, agents: ReadonlyArray<{ id: string; cwd?: string; worktreePath?: string }>): string | null {
  const a = agents.find((x) => x.id === from);
  if (a?.worktreePath || a?.cwd) return a.worktreePath || a.cwd || null;
  const home = window.cth?.harnessHomeSync?.();
  return home ? `${home}/hive/agents/${from}` : null;
}

/** Shows the file in the panel. Main never opens an agent-named file (fs:revealPath), so this previews its bytes.
 *  shortcut: readBinary caps at 10 MB, so a longer video shows its error instead; upgrade with a streamed media protocol. */
function MediaPreview({ root, rel, video }: { root: string; rel: string; video: boolean }) {
  const { t } = useTranslation();
  const st = useWorkspaceImage(root, rel);
  if (st.status === 'loading') return <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>…</span>;
  if (st.status === 'error') return <span role="alert" style={{ fontSize: 12, color: 'var(--cth-coral)' }}>{t('threads.mediaError', { path: `${root}/${rel}`, error: st.error })}</span>;
  return video
    ? <video src={st.url} controls style={{ maxWidth: '100%', maxHeight: 240 }} />
    : <img src={st.url} alt={rel} style={{ maxWidth: '100%', maxHeight: 240 }} />;
}

export function MediaLink({ path, from }: { path: string; from: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const agents = useStore((s) => s.agents);
  const target = mediaTarget(path, senderBase(from, agents));
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', gap: 4, maxWidth: '100%' }}>
      <button
        title={t('threads.previewTitle', { path })}
        onClick={() => setOpen((o) => !o)}
        style={{ border: 'none', background: 'var(--cth-cream-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', cursor: 'pointer', color: 'var(--cth-sky)', fontFamily: 'var(--cth-font-ui)', fontSize: 12, padding: '0 6px', alignSelf: 'flex-start' }}
      >{path.split('/').pop()}</button>
      {open && (target
        ? <MediaPreview root={target.root} rel={target.rel} video={VIDEO.test(path)} />
        : <span role="alert" style={{ fontSize: 12, color: 'var(--cth-coral)' }}>{t('threads.mediaError', { path, error: 'no folder to read it from' })}</span>)}
    </span>
  );
}

const ACT_COLOR: Record<string, string> = {
  request: 'var(--cth-peach)', inform: 'var(--cth-sky)', propose: 'var(--cth-lilac)',
  query: 'var(--cth-lemon)', agree: 'var(--cth-mint)', refuse: 'var(--cth-coral)', done: 'var(--cth-mint)'
};

function groupThreads(msgs: HiveMessage[], noSubject: string): Thread[] {
  const by = new Map<string, HiveMessage[]>();
  for (const m of msgs) {
    const arr = by.get(m.conversation) ?? [];
    arr.push(m);
    by.set(m.conversation, arr);
  }
  return [...by.entries()]
    .map(([conversation, list]) => {
      const sorted = [...list].sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
      return { conversation, subject: sorted[0]?.subject || noSubject, messages: sorted };
    })
    .sort((a, b) => {
      const la = a.messages[a.messages.length - 1].created_at;
      const lb = b.messages[b.messages.length - 1].created_at;
      return la < lb ? 1 : -1; // newest activity first
    });
}

export function ThreadsPanel({ agentId }: ThreadsPanelProps) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const [messages, setMessages] = useState<HiveMessage[]>([]);
  const [openThreads, setOpenThreads] = useState<Record<string, boolean>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const inbox = await window.cth.hiveInbox(agentId);
        if (alive) setMessages(inbox);
      } catch { /* keep last good state */ }
    };
    load();
    const timer = setInterval(load, 3000);
    return () => { alive = false; clearInterval(timer); };
  }, [agentId]);

  const threads = useMemo(() => groupThreads(messages, t('threads.noSubject')), [messages, t]);

  const sendReply = async (last: HiveMessage) => {
    const body = (drafts[last.conversation] ?? '').trim();
    if (!body) return;
    await window.cth.hiveSend({
      to: last.from, act: 'inform', conversation: last.conversation,
      in_reply_to: last.id, subject: 'Re: ' + last.subject, body
    }, 'human');
    setDrafts(d => ({ ...d, [last.conversation]: '' }));
  };

  if (threads.length === 0) {
    return (
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16, background: 'var(--cth-paper-200)' }}>
        <p style={{ margin: 0, fontSize: 13, color: 'var(--cth-ink-700)', textAlign: 'center', maxWidth: 280 }}>
          {t('threads.empty')}
        </p>
      </div>
    );
  }

  return (
    <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 'var(--cth-space-3)', background: 'var(--cth-paper-200)', display: 'flex', flexDirection: 'column', gap: 'var(--cth-space-3)' }}>
      {threads.map(thread => {
        const open = openThreads[thread.conversation] ?? true;
        const last = thread.messages[thread.messages.length - 1];
        return (
          <PixelPanel key={thread.conversation} variant="default" noPadding>
            <button
              onClick={() => setOpenThreads(s => ({ ...s, [thread.conversation]: !open }))}
              style={{
                display: 'flex', alignItems: 'center', gap: 8, width: '100%', textAlign: 'left',
                padding: '6px 10px', border: 'none', cursor: 'pointer', background: 'var(--cth-cream-200)',
                fontFamily: 'var(--cth-font-display)', fontSize: 'var(--cth-text-display-sm)',
                lineHeight: '14px', color: 'var(--cth-ink-900)', boxShadow: 'inset 0 -1px 0 var(--cth-ink-900)'
              }}
            >
              <span style={{ width: 12, flexShrink: 0 }}>{open ? '▾' : '▸'}</span>
              <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {thread.subject.toUpperCase()}
              </span>
              <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{thread.messages.length}</span>
            </button>

            {open && (
              <div style={{ padding: '8px 10px 10px 18px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                {thread.messages.map(m => {
                  const isExp = expanded[m.id];
                  const long = m.body.length > 120;
                  const shown = isExp || !long ? m.body : m.body.slice(0, 120) + '…';
                  // The message this one answers, quoted above it (AEON-3936).
                  const quoted = m.in_reply_to ? thread.messages.find((q) => q.id === m.in_reply_to) : undefined;
                  const media = mediaPaths(m.body);
                  return (
                    <div key={m.id} style={{ borderLeft: '2px solid var(--cth-ink-100)', paddingLeft: 8 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, fontWeight: 700, color: 'var(--cth-ink-900)' }}>{m.from}</span>
                        <span style={{
                          fontFamily: 'var(--cth-font-ui)', fontSize: 12, lineHeight: '16px', padding: '0 6px',
                          background: 'var(--cth-cream-100)', boxShadow: `inset 0 0 0 1px ${ACT_COLOR[m.act] ?? 'var(--cth-ink-300)'}`,
                          color: 'var(--cth-ink-900)'
                        }}>{m.act}</span>
                        <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--cth-ink-500)' }}>
                          {new Date(m.created_at).toLocaleString()}
                        </span>
                      </div>
                      {quoted && (
                        <blockquote dir={rtl ? 'auto' : undefined} style={{ margin: '2px 0 0', paddingLeft: 6, borderLeft: '2px solid var(--cth-ink-300)', fontFamily: 'var(--cth-font-ui)', fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-500)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                          {quoted.body.length > 120 ? quoted.body.slice(0, 120) + '…' : quoted.body}
                        </blockquote>
                      )}
                      <div dir={rtl ? 'auto' : undefined} style={{ fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: '18px', color: 'var(--cth-ink-700)', marginTop: 2, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {shown}
                        {long && (
                          <button
                            onClick={() => setExpanded(s => ({ ...s, [m.id]: !isExp }))}
                            style={{ marginLeft: 6, border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--cth-sky)', fontFamily: 'var(--cth-font-ui)', fontSize: 12, padding: 0 }}
                          >{isExp ? t('threads.less') : t('threads.more')}</button>
                        )}
                      </div>
                      {media.length > 0 && (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                          {media.map((p) => (
                            <MediaLink key={p} path={p} from={m.from} />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}

                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 4 }}>
                  <textarea
                    dir={rtl ? 'auto' : undefined}
                    value={drafts[thread.conversation] ?? ''}
                    onChange={e => setDrafts(d => ({ ...d, [thread.conversation]: e.target.value }))}
                    placeholder={t('threads.replyPlaceholder', { name: last.from })}
                    rows={2}
                    style={{
                      resize: 'vertical', width: '100%', boxSizing: 'border-box', padding: '6px 8px',
                      fontFamily: 'var(--cth-font-ui)', fontSize: 13, lineHeight: '18px',
                      color: 'var(--cth-ink-900)', background: 'var(--cth-cream-50)',
                      border: 'none', boxShadow: 'inset 0 0 0 2px var(--cth-ink-700)'
                    }}
                  />
                  <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                    <PixelButton size="sm" onClick={() => sendReply(last)} disabled={!(drafts[thread.conversation] ?? '').trim()}>
                      {t('threads.send')}
                    </PixelButton>
                  </div>
                </div>
              </div>
            )}
          </PixelPanel>
        );
      })}
    </div>
  );
}
