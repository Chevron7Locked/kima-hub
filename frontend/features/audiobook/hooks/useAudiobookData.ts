"use client";

import { useParams } from "next/navigation";
import { useAudiobookQuery } from "@/hooks/useQueries";
import { api } from "@/lib/api";

export function useAudiobookData() {
  const params = useParams();
  const audiobookId = params.id as string;

  const { data: audiobook, isLoading, refetch } = useAudiobookQuery(audiobookId);

  const heroImage = audiobook?.coverUrl
    ? api.getCoverArtUrl(audiobook.coverUrl, 1200)
    : null;
  const colorExtractionImage = audiobook?.coverUrl
    ? api.getCoverArtUrl(audiobook.coverUrl, 300, true)
    : null;

  return {
    audiobookId,
    audiobook,
    isLoading,
    refetch,
    heroImage,
    colorExtractionImage,
  };
}
