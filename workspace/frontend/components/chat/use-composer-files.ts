'use client';

import * as React from 'react';
import { toast } from 'sonner';
import { useWorkspace } from '@/lib/workspace-context';

// Keep in sync with the backend's MAX_FILE_SIZE (app/config.py); nginx's
// /v1/files client_max_body_size allows extra headroom for multipart
// overhead. Oversized files would be rejected server-side anyway, so
// reject them here with immediate feedback instead.
const MAX_FILE_SIZE = 50 * 1024 * 1024; // 50MB

export const FILE_ACCEPT =
  'image/*,.pdf,.txt,.md,.json,.csv,.xlsx,.xls,.doc,.docx,.ppt,.pptx,.zip,.xml,.html,.css,.js,.ts,.py,.rb,.go,.rs,.java,.c,.cpp,.h,.hpp,.sh,.yaml,.yml,.toml';

export interface PendingFile {
  file: File;
  preview?: string; // data URL for images
}

export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/');
}

// Queued files live per conversation, outside React, like the text drafts in
// chat-message-cache: one composer serves every thread, so a single list would
// carry a file queued in one thread into every thread opened after it. Keys
// carry the workspace and the signed-in user too: DM ids like `dm:a,b` repeat
// across workspaces, and the page can switch user without reloading.
const NO_FILES: PendingFile[] = [];
const filesByConversation = new Map<string, PendingFile[]>();
const listeners = new Set<() => void>();

export function pendingFilesKey(workspaceId: string, userId: string, conversationId: string | null): string {
  return JSON.stringify([workspaceId, userId, conversationId ?? '']);
}

export function getPendingFiles(conversationId: string): PendingFile[] {
  return filesByConversation.get(conversationId) ?? NO_FILES;
}

export function updatePendingFiles(conversationId: string, update: (files: PendingFile[]) => PendingFile[]) {
  const next = update(getPendingFiles(conversationId));
  if (next.length > 0) filesByConversation.set(conversationId, next);
  else filesByConversation.delete(conversationId);
  listeners.forEach((listener) => listener());
}

function subscribePendingFiles(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Files queued in the composer of one conversation before sending: picker,
 * paste and drag-and-drop all funnel through `addFiles`.
 */
export function useComposerFiles(conversationId: string | null) {
  const { workspace, currentUser } = useWorkspace();
  const key = pendingFilesKey(workspace?.workspaceId ?? '', currentUser.id, conversationId);
  const pendingFiles = React.useSyncExternalStore(
    subscribePendingFiles,
    () => getPendingFiles(key),
    () => NO_FILES,
  );
  // Bound to the conversation the file was added in, so a preview that
  // finishes reading after a thread switch still lands in that thread.
  const setPendingFiles = React.useCallback(
    (update: (files: PendingFile[]) => PendingFile[]) => updatePendingFiles(key, update),
    [key],
  );
  const [isDragging, setIsDragging] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const dragCountRef = React.useRef(0);

  const addFiles = React.useCallback((files: FileList | File[]) => {
    const newFiles: PendingFile[] = [];
    for (const file of Array.from(files)) {
      if (file.size > MAX_FILE_SIZE) {
        toast.error(`"${file.name}" is too large (max 50MB)`);
        continue;
      }
      if (isImageFile(file)) {
        const reader = new FileReader();
        reader.onload = (e) => {
          setPendingFiles((prev) => prev.map((pf) =>
            pf.file === file ? { ...pf, preview: e.target?.result as string } : pf
          ));
        };
        reader.readAsDataURL(file);
      }
      newFiles.push({ file });
    }
    setPendingFiles((prev) => [...prev, ...newFiles]);
  }, [setPendingFiles]);

  const removeFile = (index: number) => {
    // Previews are data URLs (FileReader), so there is no object URL to revoke.
    setPendingFiles((prev) => prev.filter((_, i) => i !== index));
  };

  const clearFiles = () => setPendingFiles(() => []);

  // Handle paste — detect images from clipboard
  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;

    const imageFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) imageFiles.push(file);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      addFiles(imageFiles);
    }
  };

  const dragHandlers = {
    onDragEnter: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCountRef.current++;
      if (e.dataTransfer.types.includes('Files')) {
        setIsDragging(true);
      }
    },
    onDragLeave: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCountRef.current--;
      if (dragCountRef.current === 0) {
        setIsDragging(false);
      }
    },
    onDragOver: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCountRef.current = 0;
      setIsDragging(false);

      if (e.dataTransfer.files.length > 0) {
        addFiles(e.dataTransfer.files);
      }
    },
  };

  /**
   * Opens the shared file input, optionally narrowed to one kind (images).
   * The accept list is restored afterwards so the next "Attach file" is not
   * stuck on the narrowed filter.
   */
  const openFilePicker = (accept?: string) => {
    const input = fileInputRef.current;
    if (!input) return;
    input.accept = accept ?? FILE_ACCEPT;
    input.click();
    if (accept) {
      setTimeout(() => {
        if (fileInputRef.current) fileInputRef.current.accept = FILE_ACCEPT;
      }, 100);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      addFiles(e.target.files);
      e.target.value = ''; // reset so same file can be selected again
    }
  };

  return {
    pendingFiles,
    addFiles,
    removeFile,
    clearFiles,
    isDragging,
    dragHandlers,
    handlePaste,
    fileInputRef,
    openFilePicker,
    handleFileSelect,
  };
}
