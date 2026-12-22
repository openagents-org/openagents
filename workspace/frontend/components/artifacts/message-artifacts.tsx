'use client';
import { useMemo } from 'react';
import { browserLinksInText, browserFabricLiveUrl } from '@/lib/thread-browser';
import { BrowserThumbnail } from './browser-thumbnail';
import { FileCode2, FileText, Folder, Globe, MonitorPlay, PanelRight } from 'lucide-react';
import { isLivePreview } from '@/lib/live-previews';
import { isWebProject, projectDisplayName } from '@/lib/web-projects';
import { useWorkspace } from '@/lib/workspace-context';
import { useT } from '@/lib/i18n';
import { artifactFromLink, openArtifactPreview } from '@/lib/thread-artifacts';

/** Markdown links and shared-browser URLs in a message, skipping code. */
function linksInMessage(content: string) {
  const text = content.replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '').replace(/(`+)[\s\S]*?\1/g, '');
  const markdown = [...text.matchAll(/(?<!!)\[([^\]\n]+)\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+"[^"]*")?\s*\)/g)].map(match => ({ href: match[2] || match[3], label: match[1] }));
  return { markdown, browser: browserLinksInText(text) };
}

/** Give linked outputs the same preview affordance as uploaded attachments. */
export function MessageArtifacts({ content, attachedIds }: { content: string; attachedIds: string[] }) {
  const { workspace, files = [], browserTabs = [] } = useWorkspace();
  const t = useT();
  const seen = new Set(attachedIds.map(id => `file:${id}`));
  const cards = [];
  // Scanning the text is the costly part on a long message; it only changes with the text.
  const links = useMemo(() => linksInMessage(content), [content]);
  const references = [
    ...links.markdown,
    ...links.browser.map(href => ({ href, label: t('threadLiveBrowser.shared') })),
  ];
  for (const match of references) {
    const artifact = artifactFromLink(match.href, files, browserTabs, workspace?.slug || workspace?.workspaceId || '');
    if (!artifact || seen.has(`${artifact.kind}:${artifact.id}`)) continue;
    seen.add(`${artifact.kind}:${artifact.id}`);
    const file = artifact.kind === 'file' ? files.find(item => item.id === artifact.id) : null;
    const tab = artifact.kind === 'browser' ? browserTabs.find(item => item.id === artifact.id) : null;
    const filename = tab?.title || tab?.url || file?.filename.split('/').at(-1) || match.label;
    const project = isWebProject(file?.contentType, filename);
    const live = isLivePreview(file?.contentType, file?.filename || '');
    const html = file?.contentType === 'text/html' || /\.html?$/i.test(file?.filename || match.label);
    cards.push({ artifact, tab, title: projectDisplayName(filename,file?.contentType), project, live, Icon: artifact.kind === 'browser' ? Globe : live ? MonitorPlay : project ? Folder : html ? FileCode2 : FileText });
  }
  if (!cards.length) return null;
  return <div className="mt-2 flex flex-col gap-2">
    {cards.map(({ artifact, tab, title, project, live, Icon }) => <button
      key={`${artifact.kind}:${artifact.id}`}
      type="button"
      aria-label={`${t('artifactPanel.open')}: ${title}`}
      onClick={() => openArtifactPreview(artifact)}
      className="block w-full max-w-xl overflow-hidden rounded-lg border bg-muted/30 text-left transition-colors hover:bg-muted/60"
    >
      {artifact.kind === 'browser' && !browserFabricLiveUrl(artifact.id) && <BrowserThumbnail tabId={artifact.id} pageUrl={tab?.url} title={title} enabled={tab?.status === 'active' && !tab.asleep} />}
      <span className="flex items-center gap-3 px-3 py-3">
      <Icon className="size-5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1"><span className="block truncate text-sm font-medium">{title}</span>{artifact.kind === 'browser' && <span className="mt-0.5 block text-xs text-muted-foreground">{t('artifactPanel.liveBrowser')}</span>}{project && <span className="mt-0.5 block text-xs text-muted-foreground">{t('webProject.kind')}</span>}{live && <span className="mt-0.5 block text-xs text-muted-foreground">{t('livePreview.kind')}</span>}</span>
      <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"><PanelRight className="size-3.5" />{t('artifact.preview')}</span>
      </span>
    </button>)}
  </div>;
}
