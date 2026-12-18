import { createContext, useContext } from "react";

import type { FilePreviewPayload, FileReferenceMetadata } from "@/lib/types";

export interface FileActionsContextValue {
  resolveMetadata: (path: string) => Promise<FileReferenceMetadata>;
  peekMetadata?: (path: string) => FileReferenceMetadata | undefined;
  loadPreview?: (path: string) => Promise<FilePreviewPayload>;
  peekPreview?: (path: string) => FilePreviewPayload | undefined;
}

export const FileActionsContext = createContext<FileActionsContextValue | undefined>(undefined);

export const FileActionsProvider = FileActionsContext.Provider;

export function useFilePreviewLoader() {
  return useContext(FileActionsContext)?.loadPreview;
}

export function useFilePreviewPeek() {
  return useContext(FileActionsContext)?.peekPreview;
}
