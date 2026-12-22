'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Download, Paperclip } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Attachment, AttachmentContent, AttachmentMedia, AttachmentTitle, AttachmentTrigger } from '@/components/ui/attachment';
import { Skeleton } from '@/components/ui/skeleton';
import { cn } from '@/lib/utils';
import { ArtifactContent } from '@/components/artifacts/artifact-content';
import { AuthenticatedImage } from '@/components/files/authenticated-image';
import { VideoStage } from '@/components/files/media-stage';
import { useFileObjectUrl } from '@/hooks/use-file-object-url';
import { workspaceApi } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { IssueDetail } from '@/lib/types';

type Attachment = NonNullable<IssueDetail['attachments']>[number];

const isImage = (file: Attachment, name: string) =>
  file.content_type?.startsWith('image/') || /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(name);
const isVideo = (file: Attachment, name: string) =>
  file.content_type?.startsWith('video/') || /\.(mp4|webm|mov|m4v|ogv)$/i.test(name);

/** Plays from an authenticated blob: the Files route only knows the files in
 *  the viewer's own list, and an attachment seen through the issue is not
 *  always there, so linking out ended on "unavailable". */
function AttachmentVideo({ file }: { file: Attachment }) {
  const t = useT();
  const { url, failed } = useFileObjectUrl(file.file_id);
  if (failed) return <span className="p-3 text-xs text-muted-foreground" role="status">{t('files.loadFailed')}</span>;
  if (!url) return <Skeleton className="block size-full rounded-none" aria-label={t('common.loading')} />;
  return <VideoStage src={url} filename={file.filename} contentType={file.content_type} size={file.size} infoOpen={false} />;
}

/**
 * Every attachment opens here, in the issue. Linking out to the Files route
 * failed for a file outside the viewer's own list, and in the desktop app the
 * link did nothing at all; the file itself was readable all along.
 */
export function IssueAttachments({ files }: {
  files: NonNullable<IssueDetail['attachments']>;
  workspaceId: string;
}) {
  const t = useT();
  const [previewId, setPreviewId] = useState<string | null>(null);
  const preview = files.find(file => file.file_id === previewId);
  if (!files.length) return null;
  return <><div className="grid w-full min-w-0 grid-cols-2 gap-3 sm:grid-cols-3">
    {files.map(file => {
      const name = file.filename.split(/[\\/]/).pop() || file.filename;
      const image = isImage(file, name);
      return <Attachment key={file.file_id} size="sm" orientation={image ? 'vertical' : 'horizontal'} className="w-full min-w-0 has-data-[slot=attachment-content]:w-full">
        <AttachmentTrigger aria-label={file.filename} className={cn(image && 'cursor-zoom-in')} onClick={() => setPreviewId(file.file_id)} />
        {/* Images keep the 4:3 frame and are shown whole (contain), not
            cropped to the primitive's square cover: a screenshot attached to
            an issue is only useful if nothing is cut off. */}
        <AttachmentMedia
          variant={image ? 'image' : 'icon'}
          className={cn(image && 'aspect-4/3 bg-muted/30 p-1.5 *:[img]:aspect-auto *:[img]:size-full *:[img]:object-contain')}
        >
          {image ? <AuthenticatedImage fileId={file.file_id} alt={name} loading="lazy" /> : <Paperclip />}
        </AttachmentMedia>
        <AttachmentContent>
          <AttachmentTitle>{name}</AttachmentTitle>
        </AttachmentContent>
      </Attachment>;
    })}
  </div>
    <Dialog open={!!preview} onOpenChange={open => { if (!open) setPreviewId(null); }}>
      {/* The dialog contract's own header and body: the header keeps the
          title clear of the close button, and the width goes on sm: so it
          beats the default sm:max-w-lg instead of squeezing the video. */}
      <DialogContent className="sm:max-w-5xl" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="truncate">{preview?.filename.split(/[\\/]/).pop()}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          {preview && (isImage(preview, preview.filename)
            ? <div className="flex items-center justify-center overflow-hidden rounded-md bg-muted/20">
              <AuthenticatedImage fileId={preview.file_id} alt={preview.filename} className="max-h-[70vh] max-w-full object-contain" />
            </div>
            : isVideo(preview, preview.filename)
              ? <div className="h-[60vh] w-full overflow-hidden rounded-md sm:aspect-video sm:h-auto sm:max-h-[70vh]">
                <AttachmentVideo file={preview} />
              </div>
              // Audio, PDF, spreadsheets, text: the same viewer as a thread's attachments.
              : <div className="h-[60vh] w-full overflow-hidden rounded-md border">
                <ArtifactContent artifact={{ kind: 'file', id: preview.file_id }} revision={0} />
              </div>)}
        </DialogBody>
        {preview && <DialogFooter>
          <Button variant="outline" onClick={() => void workspaceApi.downloadFile(preview.file_id, preview.filename.split(/[\\/]/).pop())
            .catch((error) => toast.error(error instanceof Error ? error.message : t('files.loadFailed')))}>
            <Download data-icon="inline-start" />{t('artifactPanel.download')}
          </Button>
        </DialogFooter>}
      </DialogContent>
    </Dialog>
  </>;
}
