import type { TranslationMessageFormat } from '../../server/contracts/translation-message-format';
import type { EbookImportSummary, EbookMetadata } from '../../server/contracts/ebook';

export function fetchEbookImports(): Promise<{ imports: EbookImportSummary[] }> { return requestJson('/api/library/ebooks'); }
export function uploadEbook(file: File): Promise<{ id: string; duplicate: boolean }> {
  return requestJson(`/api/library/ebooks?fileName=${encodeURIComponent(file.name)}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
}
export function retryEbookImport(id: string, encoding?: string): Promise<{ accepted: boolean }> {
  return requestJson(`/api/library/ebooks/${id}/retry`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ encoding }) });
}
export function confirmEbookImport(id: string, input: EbookMetadata): Promise<{ sourceId: string; novelId: string }> {
  return requestJson(`/api/library/ebooks/${id}/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}
import type { KnownNotificationTargets, NotificationConfig, NotificationConfigInput, NotificationRecord } from '../../server/contracts/notification';

export function fetchNotificationConfig(): Promise<NotificationConfig> { return requestJson('/api/control/preferences/notifications'); }
export function saveNotificationConfig(input: NotificationConfigInput): Promise<NotificationConfig> {
  return requestJson('/api/control/preferences/notifications', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}
export function fetchNotificationTargets(input: NotificationConfigInput): Promise<KnownNotificationTargets> {
  return requestJson('/api/control/notifications/targets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}
export function sendTestNotification(input: NotificationConfigInput): Promise<NotificationRecord> {
  return requestJson('/api/control/notifications/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}
export function fetchNotificationRecords(): Promise<{ records: NotificationRecord[] }> { return requestJson('/api/control/notifications/records'); }
import type { StoredTermExtractionRun, StoredTermTranslationRun, TranslationTermStatus } from '../../server/core/novel-repository';
import type { TranslationProfile, TranslationProfileInput, TranslationChapterDetail, TranslationUnitStatuses } from '../../server/core/translation-service';
export type { TranslationUnitStatus, TranslationUnitStatuses } from '../../server/core/translation-service';
import type { HealthPayload } from '../../server/routes/health';
import type {
  ControlLlmProviderModelsPayload,
  ControlLlmProvidersPayload,
  ControlNeo4jPayload,
  ControlNetworkProxyPayload,
  ControlPreviewPayload,
  ControlReaderTypographyPayload,
  ControlSourcesPayload,
  ControlTaskPayload,
  ControlTasksPayload,
} from '../../server/routes/control-center';
import type {
  LibraryAliasPayload,
  LibraryAssistantPayload,
  LibraryBookmarkPayload,
  LibraryChapterDetailPayload,
  LibraryKnowledgeGraphBuildPayload,
  LibraryKnowledgeGraphPayload,
  LibraryKnowledgeGraphProfilePayload,
  LibraryMediaBatchPayload,
  LibraryMediaPayload,
  LibraryNovelDetailPayload,
  LibraryNovelSummaryPayload,
  LibraryReaderTypographyPayload,
  LibraryReadingProgressPayload,
  LibraryTranslationTermPayload,
  LibraryTranslationTermsPayload,
} from '../../server/routes/library';

export type LibraryExportFormat = 'markdown' | 'txt' | 'epub';
export type LibraryKnowledgeGraphBuildMode = 'full' | 'incremental' | 'rebuild';

export interface UpdateNetworkProxyInput {
  enabled: boolean;
  protocol: 'http' | 'https';
  host: string;
  port: number | null;
  username: string;
  password: string;
  bypassHosts: string[];
}

export type ModelCapability = 'chat' | 'embedding' | 'rerank';
export type ModelCapabilityMode = 'manual' | 'auto';
export type LlmProviderType = 'openai-compatible' | 'anthropic' | 'google-generative-ai' | 'ollama';

export interface UpdateLlmModelInput {
  id: string;
  label: string;
  modelId: string;
  enabled: boolean;
  capabilityMode: ModelCapabilityMode;
  capabilities: ModelCapability[];
  defaultFor: ModelCapability[];
  contextWindowTokens?: number;
  translationMessageFormat?: TranslationMessageFormat;
}

export interface UpdateLlmProviderInput {
  id: string;
  label: string;
  type: LlmProviderType;
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  organization: string;
  models: UpdateLlmModelInput[];
}

export interface DiscoverLlmProviderModelsInput {
  label: string;
  type: LlmProviderType;
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  organization: string;
}

export interface UpdateNeo4jInput {
  enabled: boolean;
  uri: string;
  username: string;
  password: string;
  database: string;
}

export interface UpdateKnowledgeGraphProfileInput {
  chatModel?: { providerId?: string; modelId?: string } | null;
  extractionModels?: Array<{ providerId?: string; modelId?: string; maxConcurrency?: number }> | null;
  embeddingModel?: { providerId?: string; modelId?: string } | null;
  rerankModel?: { providerId?: string; modelId?: string } | null;
  extractionConcurrency?: number;
  neo4j?: {
    enabled?: boolean;
    uri?: string;
    username?: string;
    password?: string;
    database?: string;
  } | null;
}

export async function fetchHealth(): Promise<HealthPayload> {
  const response = await fetch('/api/health');

  if (!response.ok) {
    throw new Error(`Health check failed with status ${response.status}`);
  }

  return (await response.json()) as HealthPayload;
}

export async function fetchControlSources(): Promise<ControlSourcesPayload> {
  return requestJson<ControlSourcesPayload>('/api/control/sources');
}

export async function fetchNetworkProxy(): Promise<ControlNetworkProxyPayload> {
  return requestJson<ControlNetworkProxyPayload>('/api/control/network-proxy');
}

export async function fetchLlmProvidersPreferences(): Promise<ControlLlmProvidersPayload> {
  return requestJson<ControlLlmProvidersPayload>('/api/control/preferences/llm-providers');
}

export async function updateLlmProvidersPreferences(
  providers: UpdateLlmProviderInput[],
): Promise<ControlLlmProvidersPayload> {
  const response = await fetch('/api/control/preferences/llm-providers', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ providers }),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'LLM preferences update failed');
  }

  return (await response.json()) as ControlLlmProvidersPayload;
}

export async function discoverLlmProviderModels(
  provider: DiscoverLlmProviderModelsInput,
): Promise<ControlLlmProviderModelsPayload> {
  const response = await fetch('/api/control/preferences/llm-providers/discover-models', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ provider }),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'LLM model discovery failed');
  }

  return (await response.json()) as ControlLlmProviderModelsPayload;
}

export async function validateLlmProviderModel(
  providerId: string,
  modelId: string,
): Promise<ControlLlmProvidersPayload> {
  const response = await fetch(
    `/api/control/preferences/llm-providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}/validate`,
    {
      method: 'POST',
    },
  );

  if (!response.ok) {
    throw await buildRequestError(response, 'LLM model validation failed');
  }

  return (await response.json()) as ControlLlmProvidersPayload;
}

export async function fetchNeo4jPreferences(): Promise<ControlNeo4jPayload> {
  return requestJson<ControlNeo4jPayload>('/api/control/preferences/neo4j');
}

export async function updateNeo4jPreferences(
  input: UpdateNeo4jInput,
): Promise<ControlNeo4jPayload> {
  const response = await fetch('/api/control/preferences/neo4j', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Neo4j preferences update failed');
  }

  return (await response.json()) as ControlNeo4jPayload;
}

export async function validateNeo4jPreferences(): Promise<ControlNeo4jPayload> {
  const response = await fetch('/api/control/preferences/neo4j/validate', {
    method: 'POST',
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Neo4j validation failed');
  }

  return (await response.json()) as ControlNeo4jPayload;
}

export async function fetchReaderTypographyPreferences(): Promise<ControlReaderTypographyPayload> {
  return requestJson<ControlReaderTypographyPayload>('/api/control/preferences/reader-typography');
}

export interface UpdateReaderTypographyInput {
  fontSize?: number;
  fontSizePreset?: 'small' | 'medium' | 'large';
  lineHeight?: number;
  paragraphSpacing?: number;
  fontFamilyPreset?: 'sans' | 'serif' | 'monospace' | 'custom';
  fontFamilyCustom?: string;
}

export async function updateReaderTypographyPreferences(
  input: UpdateReaderTypographyInput,
): Promise<ControlReaderTypographyPayload> {
  const response = await fetch('/api/control/preferences/reader-typography', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Reader typography preferences update failed');
  }

  return (await response.json()) as ControlReaderTypographyPayload;
}

export async function fetchLibraryReaderTypography(
  sourceId: string,
  novelId: string,
): Promise<LibraryReaderTypographyPayload> {
  return requestJson<LibraryReaderTypographyPayload>(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/reader-typography`);
}

export async function updateLibraryReaderTypography(
  sourceId: string,
  novelId: string,
  input: UpdateReaderTypographyInput,
): Promise<LibraryReaderTypographyPayload> {
  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/reader-typography`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(input),
    },
  );

  if (!response.ok) {
    throw await buildRequestError(response, 'Library reader typography update failed');
  }

  return (await response.json()) as LibraryReaderTypographyPayload;
}

export async function deleteLibraryReaderTypography(
  sourceId: string,
  novelId: string,
): Promise<LibraryReaderTypographyPayload> {
  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/reader-typography`,
    {
      method: 'DELETE',
    },
  );

  if (!response.ok) {
    throw await buildRequestError(response, 'Library reader typography reset failed');
  }

  return (await response.json()) as LibraryReaderTypographyPayload;
}

export async function updateNetworkProxy(
  input: UpdateNetworkProxyInput,
): Promise<ControlNetworkProxyPayload> {
  const response = await fetch('/api/control/network-proxy', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Proxy config update failed');
  }

  return (await response.json()) as ControlNetworkProxyPayload;
}

export async function validateNetworkProxy(targetUrl?: string): Promise<ControlNetworkProxyPayload> {
  const response = await fetch('/api/control/network-proxy/validate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      ...(targetUrl ? { targetUrl } : {}),
    }),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Proxy validation failed');
  }

  return (await response.json()) as ControlNetworkProxyPayload;
}

export async function fetchNovelPreview(
  sourceId: string,
  novelId: string,
  kind: 'direct' | 'browser' = 'direct',
): Promise<ControlPreviewPayload> {
  const query = new URLSearchParams({ sourceId, novelId, kind });
  return requestJson<ControlPreviewPayload>(`/api/control/preview?${query.toString()}`);
}

export async function createControlTask(input: {
  sourceId: string;
  novelId: string;
  kind?: 'direct' | 'browser';
  chapterIds?: string[];
  forceRefetch?: boolean;
  chapterConcurrency?: number;
  chapterRetryCount?: number;
}): Promise<ControlTaskPayload> {
  const response = await fetch('/api/control/tasks', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Task creation failed');
  }

  return (await response.json()) as ControlTaskPayload;
}

export async function fetchTask(taskId: string): Promise<ControlTaskPayload> {
  return requestJson<ControlTaskPayload>(`/api/control/tasks/${taskId}`);
}

export async function fetchRecentTasks(limit = 8): Promise<ControlTasksPayload> {
  return requestJson<ControlTasksPayload>(`/api/control/tasks?limit=${limit}`);
}

export async function fetchLibraryNovels(query?: string): Promise<LibraryNovelSummaryPayload> {
  const search = query?.trim()
    ? `?q=${encodeURIComponent(query.trim())}`
    : '';

  return requestJson<LibraryNovelSummaryPayload>(`/api/library/novels${search}`);
}

export async function fetchLibraryNovel(
  sourceId: string,
  novelId: string,
): Promise<LibraryNovelDetailPayload> {
  return requestJson<LibraryNovelDetailPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}`,
  );
}

export async function fetchLibraryChapter(
  sourceId: string,
  novelId: string,
  chapterId: string,
): Promise<LibraryChapterDetailPayload> {
  return requestJson<LibraryChapterDetailPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/chapters/${encodeURIComponent(chapterId)}`,
  );
}

export async function fetchLibraryKnowledgeGraph(
  sourceId: string,
  novelId: string,
): Promise<LibraryKnowledgeGraphPayload> {
  return requestJson<LibraryKnowledgeGraphPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph`,
  );
}

export async function updateLibraryKnowledgeGraphProfile(
  sourceId: string,
  novelId: string,
  input: UpdateKnowledgeGraphProfileInput,
): Promise<LibraryKnowledgeGraphProfilePayload> {
  return requestJson<LibraryKnowledgeGraphProfilePayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph/profile`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function buildLibraryKnowledgeGraph(
  sourceId: string,
  novelId: string,
  mode: LibraryKnowledgeGraphBuildMode = 'incremental',
): Promise<LibraryKnowledgeGraphBuildPayload> {
  return requestJson<LibraryKnowledgeGraphBuildPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph/build`,
    {
      method: 'POST',
      ...(mode === 'incremental'
        ? {}
        : {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode }),
          }),
    },
  );
}

export async function pauseLibraryKnowledgeGraph(
  sourceId: string,
  novelId: string,
): Promise<LibraryKnowledgeGraphBuildPayload> {
  return requestJson<LibraryKnowledgeGraphBuildPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph/pause`,
    {
      method: 'POST',
    },
  );
}

export async function resumeLibraryKnowledgeGraph(
  sourceId: string,
  novelId: string,
): Promise<LibraryKnowledgeGraphBuildPayload> {
  return requestJson<LibraryKnowledgeGraphBuildPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph/resume`,
    {
      method: 'POST',
    },
  );
}

export interface SyncNeo4jKnowledgeGraphResult {
  synced: boolean;
  message: string;
  entityCount: number;
  relationCount: number;
}

export async function syncLibraryKnowledgeGraphToNeo4j(
  sourceId: string,
  novelId: string,
): Promise<SyncNeo4jKnowledgeGraphResult> {
  return requestJson<SyncNeo4jKnowledgeGraphResult>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph/sync-neo4j`,
    {
      method: 'POST',
    },
  );
}

    export async function deleteLibraryKnowledgeGraph(
      sourceId: string,
      novelId: string,
    ): Promise<LibraryKnowledgeGraphPayload> {
      const response = await fetch(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/graph`, {
        method: 'DELETE',
      });

      if (!response.ok) {
        throw await buildRequestError(response, 'Knowledge graph clear failed');
      }

      return (await response.json()) as LibraryKnowledgeGraphPayload;
    }

export async function askLibraryAssistant(
  sourceId: string,
  novelId: string,
  message: string,
  chapterId?: string,
): Promise<LibraryAssistantPayload> {
  return requestJson<LibraryAssistantPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/assistant/chat`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        ...(chapterId ? { chapterId } : {}),
      }),
    },
  );
}

export async function cacheLibraryMedia(
  sourceId: string,
  novelId: string,
  chapterId: string,
  mediaId: string,
): Promise<LibraryMediaPayload> {
  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/chapters/${encodeURIComponent(chapterId)}/media/${encodeURIComponent(mediaId)}/cache`,
    {
      method: 'POST',
    },
  );

  if (!response.ok) {
    throw await buildRequestError(response, 'Media cache failed');
  }

  return (await response.json()) as LibraryMediaPayload;
}

export async function cacheLibraryNovelMedia(
  sourceId: string,
  novelId: string,
): Promise<LibraryMediaBatchPayload> {
  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/media/cache`,
    {
      method: 'POST',
    },
  );

  if (!response.ok) {
    throw await buildRequestError(response, 'Media batch cache failed');
  }

  return (await response.json()) as LibraryMediaBatchPayload;
}

export async function createLibraryAlias(
  sourceId: string,
  novelId: string,
  alias: string,
): Promise<LibraryAliasPayload> {
  return requestJson<LibraryAliasPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/aliases`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias }),
    },
  );
}

export async function updateLibraryAlias(
  sourceId: string,
  novelId: string,
  aliasId: string,
  alias: string,
): Promise<LibraryAliasPayload> {
  return requestJson<LibraryAliasPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/aliases/${encodeURIComponent(aliasId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ alias }),
    },
  );
}

export async function deleteLibraryAlias(
  sourceId: string,
  novelId: string,
  aliasId: string,
): Promise<void> {
  await requestVoid(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/aliases/${encodeURIComponent(aliasId)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function updateLibraryReadingProgress(
  sourceId: string,
  novelId: string,
  chapterId: string,
): Promise<LibraryReadingProgressPayload> {
  return requestJson<LibraryReadingProgressPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/progress`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapterId }),
    },
  );
}

export async function createLibraryBookmark(
  sourceId: string,
  novelId: string,
  chapterId: string,
  note: string,
): Promise<LibraryBookmarkPayload> {
  return requestJson<LibraryBookmarkPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/bookmarks`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapterId, note }),
    },
  );
}

export async function updateLibraryBookmark(
  sourceId: string,
  novelId: string,
  bookmarkId: string,
  note: string,
): Promise<LibraryBookmarkPayload> {
  return requestJson<LibraryBookmarkPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    },
  );
}

export async function deleteLibraryBookmark(
  sourceId: string,
  novelId: string,
  bookmarkId: string,
): Promise<void> {
  await requestVoid(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
    {
      method: 'DELETE',
    },
  );
}

// ── 翻译任务 ──

export interface TranslationBuildPayload {
  translation: {
    chapterIds?: string[] | null;
    status: string;
    stage: string;
    progressPercent: number;
    message: string;
    errorMessage: string | null;
    startedAt: string | null;
    completedAt: string | null;
    totalUnits: number;
    translatedChapters: number;
    failedChapters: number;
    currentChapterParagraphs: number;
    currentChapterTranslatedParagraphs: number;
    totalTranslatedParagraphs: number;
    totalParagraphEstimate: number;
  };
}

export async function startLibraryTranslation(
  sourceId: string,
  novelId: string,
  modelOverride?: string,
  fromScratch?: boolean,
  chapterIds?: string[],
): Promise<TranslationBuildPayload> {
  const body: Record<string, unknown> = {};
  if (modelOverride) body.modelOverride = modelOverride;
  if (fromScratch) body.fromScratch = true;
  if (chapterIds) body.chapterIds = chapterIds;

  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/start`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );

  if (!response.ok) {
    throw await buildRequestError(response, 'Translation start failed');
  }

  return (await response.json()) as TranslationBuildPayload;
}

export async function cancelLibraryTranslation(
  sourceId: string,
  novelId: string,
): Promise<TranslationBuildPayload> {
  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/cancel`,
    { method: 'POST' },
  );
  if (!response.ok) throw await buildRequestError(response, 'Translation cancel failed');
  return (await response.json()) as TranslationBuildPayload;
}

export async function fetchLibraryTranslationBuild(
  sourceId: string,
  novelId: string,
): Promise<TranslationBuildPayload> {
  return requestJson<TranslationBuildPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/build`,
  );
}

export type ChapterTranslationPayload = TranslationChapterDetail;

export async function fetchLibraryTranslationUnits(sourceId: string, novelId: string): Promise<TranslationUnitStatuses> {
  return requestJson<TranslationUnitStatuses>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/units`,
  );
}

export async function fetchLibraryTranslationChapter(
  sourceId: string,
  novelId: string,
  chapterId: string,
  sourceLang: string,
  targetLang: string,
): Promise<ChapterTranslationPayload | null> {
  const url = `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/chapters/${encodeURIComponent(chapterId)}?sourceLang=${encodeURIComponent(sourceLang)}&targetLang=${encodeURIComponent(targetLang)}`;
  try {
    return await requestJson<ChapterTranslationPayload>(url);
  } catch {
    return null;
  }
}

export function buildLibraryExportDownloadUrl(
  sourceId: string,
  novelId: string,
  format: LibraryExportFormat,
  mode?: string,
  sourceLang?: string,
  targetLang?: string,
): string {
  const params = new URLSearchParams();
  if (mode) params.set('mode', mode);
  if (sourceLang) params.set('sourceLang', sourceLang);
  if (targetLang) params.set('targetLang', targetLang);
  const qs = params.toString();
  return `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/exports/${encodeURIComponent(format)}/download${qs ? `?${qs}` : ''}`;
}

// ── 术语库 ──

export async function fetchLibraryTranslationTerms(
  sourceId: string,
  novelId: string,
): Promise<LibraryTranslationTermsPayload> {
  return requestJson<LibraryTranslationTermsPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/terms`,
  );
}

export interface CreateTranslationTermInput {
  sourceTerm: string;
  targetTerm?: string | null;
  entityType?: string | null;
  note?: string | null;
  priority?: number;
}

export async function createLibraryTranslationTerm(
  sourceId: string,
  novelId: string,
  input: CreateTranslationTermInput,
): Promise<LibraryTranslationTermPayload> {
  return requestJson<LibraryTranslationTermPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/terms`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export interface UpdateTranslationTermInput {
  status?: TranslationTermStatus;
  targetTerm?: string | null;
  entityType?: string | null;
  note?: string | null;
  priority?: number;
}

export async function updateLibraryTranslationTerm(
  sourceId: string,
  novelId: string,
  termId: string,
  updates: UpdateTranslationTermInput,
): Promise<LibraryTranslationTermPayload> {
  return requestJson<LibraryTranslationTermPayload>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/terms/${encodeURIComponent(termId)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    },
  );
}

export async function deleteLibraryTranslationTerm(
  sourceId: string,
  novelId: string,
  termId: string,
): Promise<void> {
  await requestVoid(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/terms/${encodeURIComponent(termId)}`,
    {
      method: 'DELETE',
    },
  );
}

export interface ImportGraphEntitiesToTermsResult {
  imported: number;
  updated: number;
  skipped: number;
}

export async function importGraphEntitiesToTerms(
  sourceId: string,
  novelId: string,
): Promise<ImportGraphEntitiesToTermsResult> {
  return requestJson<ImportGraphEntitiesToTermsResult>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate/terms/import-from-graph`,
    { method: 'POST' },
  );
}

// ── 翻译 ──

export type TranslationExportMode = 'original' | 'translated' | 'bilingual';

export interface TranslationPreferencesPayload {
  config: {
    sourceLang: string;
    targetLang: string;
    termExtractionModel: { providerId?: string; modelId?: string } | null;
    translationModels: Array<{ providerId?: string; modelId?: string }>;
    translationConcurrency: number;
    preferredTranslationModelKey: string | null;
    enableLlmInteractionLog: boolean;
    autoRejectUntranslatedTerms: boolean;
    defaultExportMode: TranslationExportMode;
  };
  updatedAt: string | null;
}

export async function fetchTranslationPreferences(): Promise<TranslationPreferencesPayload> {
  return requestJson<TranslationPreferencesPayload>('/api/control/preferences/translation');
}

export async function updateTranslationPreferences(
  input: Record<string, unknown>,
): Promise<TranslationPreferencesPayload> {
  const response = await fetch('/api/control/preferences/translation', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Translation preferences update failed');
  }

  return (await response.json()) as TranslationPreferencesPayload;
}

// ── Model Gateway ──

export interface ModelGatewayPayload {
  chat?: { providerId: string; modelId: string };
  embedding?: { providerId: string; modelId: string };
  rerank?: { providerId: string; modelId: string };
}

export async function fetchModelGateway(): Promise<ModelGatewayPayload> {
  return requestJson<ModelGatewayPayload>('/api/control/preferences/model-gateway');
}

export async function updateModelGateway(
  input: ModelGatewayPayload,
): Promise<ModelGatewayPayload> {
  const response = await fetch('/api/control/preferences/model-gateway', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });

  if (!response.ok) {
    throw await buildRequestError(response, 'Model gateway update failed');
  }

  return (await response.json()) as ModelGatewayPayload;
}

// ── 定时更新调度 ──

export interface SchedulingConfig {
  enabled: boolean;
  mode: 'interval' | 'cron' | 'weekly';
  intervalHours: number;
  cronExpression: string;
  weeklyDays: number[];
  weeklyTime: string;
  summaryModel: { providerId: string; modelId: string } | null;
  updatedAt: string | null;
  lastCheckRun?: {
    id: string;
    startedAt: string;
    completedAt: string | null;
    status: string;
    totalChecked: number;
    newChaptersFound: number;
    skipped: number;
    errored: number;
  } | null;
}

export interface SchedulingNovelEntry {
  sourceId: string;
  novelId: string;
  title: string;
  enabled: boolean;
  autoTranslate: boolean;
  autoSummarize: boolean;
  notifyOnUpdate: boolean;
  summarizeModel: { providerId: string; modelId: string } | null;
  lastCheckedAt: string | null;
  lastCheckResult: 'new_chapters' | 'up_to_date' | 'error' | null;
  lastCheckMessage: string | null;
  hasSummary: boolean;
}

export interface SchedulingNovelDetail {
  sourceId: string;
  novelId: string;
  enabled: boolean;
  autoTranslate: boolean;
  autoSummarize: boolean;
  notifyOnUpdate: boolean;
  summarizeModel: { providerId: string; modelId: string } | null;
  lastCheckedAt: string | null;
  lastCheckResult: 'new_chapters' | 'up_to_date' | 'error' | null;
  lastCheckMessage: string | null;
  hasSummary: boolean;
  updatedAt: string;
}

export interface SchedulingNovelsPayload {
  novels: SchedulingNovelEntry[];
}

export interface SchedulingRunSummary {
  id: string;
  runId: string;
  sourceId: string;
  novelId: string;
  chapterIds: string[];
  summary: string;
  providerId: string;
  modelId: string;
  createdAt: string;
}

export interface SchedulingRun {
  id: string;
  startedAt: string;
  completedAt: string | null;
  status: 'running' | 'completed';
  totalChecked: number;
  newChaptersFound: number;
  skipped: number;
  errored: number;
  summaries: SchedulingRunSummary[];
  results?: import('../../server/contracts/scheduling-run').SchedulingNovelResult[] | null;
}

export interface SchedulingRunsPayload {
  runs: SchedulingRun[];
}

export async function fetchSchedulingConfig(): Promise<SchedulingConfig> {
  const response = await fetch('/api/control/scheduling');
  if (!response.ok) {
    throw new Error(`获取调度配置失败 (${response.status})`);
  }
  return response.json();
}

export async function updateSchedulingConfig(input: Partial<SchedulingConfig>): Promise<SchedulingConfig> {
  const response = await fetch('/api/control/scheduling', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    throw new Error(`更新调度配置失败 (${response.status})`);
  }
  return response.json();
}

export async function fetchNovelScheduling(sourceId: string, novelId: string): Promise<SchedulingNovelDetail> {
  const response = await fetch(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/scheduling`);
  if (!response.ok) {
    throw new Error(`获取书籍调度状态失败 (${response.status})`);
  }
  return response.json();
}

export async function updateNovelScheduling(
  sourceId: string,
  novelId: string,
  input: {
    enabled: boolean;
    autoTranslate?: boolean;
    autoSummarize?: boolean;
    notifyOnUpdate?: boolean;
    summarizeModel?: { providerId: string; modelId: string } | null;
  },
): Promise<SchedulingNovelDetail> {
  const response = await fetch(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/scheduling`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    throw new Error(`更新书籍调度状态失败 (${response.status})`);
  }
  return response.json();
}

export async function fetchSchedulingNovels(): Promise<SchedulingNovelsPayload> {
  const response = await fetch('/api/library/scheduling/novels');
  if (!response.ok) {
    throw new Error(`获取调度书单失败 (${response.status})`);
  }
  return response.json();
}

export async function updateSchedulingNovels(
  entries: Array<{
    sourceId: string;
    novelId: string;
    enabled: boolean;
    autoTranslate?: boolean;
    autoSummarize?: boolean;
    notifyOnUpdate?: boolean;
    summarizeModel?: { providerId: string; modelId: string } | null;
  }>,
): Promise<void> {
  const response = await fetch('/api/library/scheduling/novels', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ novels: entries }),
  });
  if (!response.ok) {
    throw new Error(`更新调度书单失败 (${response.status})`);
  }
}

export async function fetchSchedulingRuns(limit: number, offset: number): Promise<SchedulingRunsPayload> {
  return requestJson<SchedulingRunsPayload>(`/api/control/scheduling/runs?limit=${limit}&offset=${offset}`);
}

// ── OPDS 书源服务 ──

export interface OpdsCompilationRun {
  id: string;
  startedAt: string;
  completedAt: string | null;
  status: 'running' | 'completed';
  totalScanned: number;
  compiled: number;
  skipped: number;
  errored: number;
}

export interface OpdsConfig {
  enabled: boolean;
  scanCronExpression: string;
  updatedAt: string | null;
  lastRun: OpdsCompilationRun | null;
}

export interface OpdsNovelEntry {
  sourceId: string;
  novelId: string;
  title: string;
  opdsVisible: boolean;
  contentUpdatedAt: string | null;
  epubCompiledAt: string | null;
  hasTranslation: boolean;
}

export interface OpdsNovelsPayload {
  novels: OpdsNovelEntry[];
}

export interface OpdsRunsPayload {
  runs: OpdsCompilationRun[];
}

export interface NovelOpdsStatus {
  sourceId: string;
  novelId: string;
  title: string;
  opdsVisible: boolean;
  contentUpdatedAt: string | null;
  epubCompiledAt: string | null;
  hasTranslation: boolean;
}

export async function fetchOpdsConfig(): Promise<OpdsConfig> {
  return requestJson<OpdsConfig>('/api/control/preferences/opds');
}

export async function updateOpdsConfig(
  input: Partial<Pick<OpdsConfig, 'enabled' | 'scanCronExpression'>>,
): Promise<OpdsConfig> {
  const response = await fetch('/api/control/preferences/opds', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    throw await buildRequestError(response, 'OPDS 配置更新失败');
  }
  return (await response.json()) as OpdsConfig;
}

export async function fetchOpdsNovels(): Promise<OpdsNovelsPayload> {
  return requestJson<OpdsNovelsPayload>('/api/library/opds/novels');
}

export async function updateOpdsNovels(
  entries: Array<{ sourceId: string; novelId: string; visible: boolean }>,
): Promise<{ ok: boolean }> {
  const response = await fetch('/api/library/opds/novels', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ novels: entries }),
  });
  if (!response.ok) {
    throw await buildRequestError(response, 'OPDS 书单更新失败');
  }
  return (await response.json()) as { ok: boolean };
}

export async function fetchOpdsRuns(limit = 20, offset = 0): Promise<OpdsRunsPayload> {
  return requestJson<OpdsRunsPayload>(`/api/control/opds/runs?limit=${limit}&offset=${offset}`);
}

export async function fetchNovelOpdsStatus(
  sourceId: string,
  novelId: string,
): Promise<NovelOpdsStatus> {
  return requestJson<NovelOpdsStatus>(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/opds`,
  );
}

export async function updateNovelOpdsVisible(
  sourceId: string,
  novelId: string,
  visible: boolean,
): Promise<NovelOpdsStatus> {
  const response = await fetch(
    `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/opds`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visible }),
    },
  );
  if (!response.ok) {
    throw await buildRequestError(response, 'OPDS 可见性更新失败');
  }
  return (await response.json()) as NovelOpdsStatus;
}

async function requestJson<TPayload>(url: string, init?: RequestInit): Promise<TPayload> {
  const response = await fetch(url, init);

  if (!response.ok) {
    throw await buildRequestError(response, `Request failed with status ${response.status}`);
  }

  return (await response.json()) as TPayload;
}

// ── 精翻工作区 ──
export type RefinedTaskStage = 'glossary_setup' | 'glossary_translation' | 'translating' | 'checking' | 'reviewing' | 'revising' | 'completed';
export interface RefinedTask { externalTokenConfigured?: boolean; executionMode?: 'workflow' | 'agent' | 'external'; id: string; sourceId: string | null; novelId: string | null; name: string; novelTitle: string; author: string; sourceMetadata: { title: string; author: string; description: string; tags: string[]; infoPageUrl: string }; translatedMetadata: { title: string | null; author: string | null; description: string | null; tags: string[] }; sourceLang: string; targetLang: string; status: string; stage: RefinedTaskStage; modelConfig: RefinedModelConfigInput & { concurrency: number; maxReviewRounds: number }; deletedAt: string | null; createdAt: string; updatedAt: string; progress?: { total: number; completed: number; failed: number }; }
export interface RefinedTaskDetail { agent?: import('../../server/contracts/refined-agent').AgentState | null; revisions?: import('../../server/contracts/refined-revision').RefinedRevisionRecord[]; task: RefinedTask; chapters: Array<{ chapterId: string; chapterIndex: number; title: string; translatedTitle: string | null; status: string; reviewRound: number; reviewScore: number | null }>; progress: { total: number; translated: number; pending: number; failed: number; skipped: number; reviewedChapters: number; currentRound: number }; stepProgress: { glossary: { total: number; confirmed: number; excluded: number }; chapters: { total: number; reviewed: number; needsAttention: number } }; logs: Array<{ id: string; level: string; message: string; createdAt: string }>; checkpoints: Array<{ stage: RefinedTaskStage; state: Record<string, unknown>; updatedAt: string }>; transitions: Array<{ id: string; fromStage: RefinedTaskStage | null; toStage: RefinedTaskStage; condition: string; chapterId: string | null; reviewRound: number | null; createdAt: string }>; workflow: Array<{ id: RefinedTaskStage; label: string; automatic: boolean }>; }
export interface RefinedTerm { id: string; sourceTerm: string; targetTerm: string | null; entityType: string | null; priority: number; suggestion: string | null; status: 'pending' | 'confirmed' | 'excluded'; }
export interface RefinedSegment { id: string; taskId: string; chapterId: string; revisionState?: import('../../server/contracts/refined-finalization').ParagraphRevisionState; paragraphIndex: number; sourceText: string; translatedText: string | null; status: 'pending' | 'translated' | 'skipped' | 'failed'; }
export async function fetchRefinedTasks(recycleBin = false): Promise<{ tasks: RefinedTask[] }> { return requestJson(`/api/refined-translations/tasks${recycleBin ? '?recycleBin=true' : ''}`); }
export interface RefinedModelRouteInput { providerId: string; modelId: string; thinkingEnabled?: boolean; }
export interface RefinedModelConfigInput { termExtractionModel?: RefinedModelRouteInput | null; termTranslationModel?: RefinedModelRouteInput | null; translationModels?: RefinedModelRouteInput[]; omissionModel?: RefinedModelRouteInput | null; reviewModel?: RefinedModelRouteInput | null; concurrency?: number; maxReviewRounds?: number; maxParagraphRevisions?: number; }
export function rotateExternalToken(taskId: string, replaceExisting: boolean): Promise<{ token: string }> {
  return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/external-token`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ replaceExisting }) });
}
export async function createRefinedTask(input: { executionMode?: 'workflow' | 'agent' | 'external'; agentConfig?: import('../../server/contracts/refined-agent').AgentConfig; reuseTaskId?: string; sourceId: string; novelId: string; name?: string; sourceLang?: string; targetLang?: string; modelConfig?: RefinedModelConfigInput }): Promise<{ task: RefinedTask }> { return requestJson('/api/refined-translations/tasks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function updateRefinedTask(taskId: string, input: { name?: string; sourceLang?: string; targetLang?: string; modelConfig?: RefinedModelConfigInput }): Promise<{ task: RefinedTask }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function fetchRefinedTask(taskId: string): Promise<RefinedTaskDetail> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}`); }
export type RefinedReviewResolution = 'open' | 'accepted' | 'partially_accepted' | 'rejected' | 'resolved' | 'ignored' | 'superseded';
export interface RefinedReview { id: string; chapterId: string; reviewRound: number; severity: string; suggestion: string; replacementText: string | null; paragraphIndices: number[]; scores: Record<string, number>; forceChange: boolean; resolved: boolean; resolution: RefinedReviewResolution; resolutionNote: string | null; createdAt: string; }
export async function fetchRefinedChapter(taskId: string, chapterId: string): Promise<{ chapter: { title: string }; segments: RefinedSegment[]; reviews: RefinedReview[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}`); }
export async function updateRefinedChapterTitle(taskId: string, chapterId: string, translatedTitle: string): Promise<{ chapter: { translatedTitle: string | null } }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}/title`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ translatedTitle }) }); }
export async function fetchRefinedReviews(taskId: string): Promise<{ reviews: RefinedReview[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/reviews`); }
export async function fetchRefinedTerms(taskId: string): Promise<{ terms: RefinedTerm[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms`); }
export async function extractRefinedTerms(taskId: string): Promise<{ terms: RefinedTerm[]; candidates: number; added: number; total: number }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms/extract`, { method: 'POST' }); }
export async function createRefinedTerm(taskId: string, input: { sourceTerm: string; targetTerm?: string; entityType?: string; priority?: number }): Promise<{ term: RefinedTerm }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function updateRefinedTerm(taskId: string, termId: string, input: Partial<Pick<RefinedTerm, 'targetTerm' | 'entityType' | 'priority' | 'suggestion' | 'status'>>): Promise<{ term: RefinedTerm }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms/${encodeURIComponent(termId)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function deleteRefinedTerm(taskId: string, termId: string): Promise<void> { await requestVoid(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms/${encodeURIComponent(termId)}`, { method: 'DELETE' }); }
export async function bulkUpdateRefinedTerms(taskId: string, termIds: string[], status: 'confirmed' | 'excluded'): Promise<{ terms: RefinedTerm[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms/bulk-status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ termIds, status }) }); }
export async function bulkDeleteRefinedTerms(taskId: string, termIds: string[]): Promise<{ deletedIds: string[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms/bulk-delete`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ termIds }) }); }
export async function updateRefinedSegment(taskId: string, chapterId: string, paragraphIndex: number, translatedText: string, status: RefinedSegment['status'] = 'translated'): Promise<void> { await requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}/segments/${paragraphIndex}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ translatedText, status }) }); }
export async function suggestRefinedTranslationGlossaryRevision(taskId: string, termId: string, feedback: string): Promise<{ suggestion: string }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/terms/${encodeURIComponent(termId)}/agent-suggestion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feedback }) }); }
export async function suggestRefinedTranslationSegmentRevision(taskId: string, chapterId: string, paragraphIndex: number, feedback: string): Promise<{ suggestion: string }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}/segments/${paragraphIndex}/agent-suggestion`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ feedback }) }); }
export type RefinedChapterAgentMode = 'read' | 'edit_review' | 'edit_skip_review';
export interface RefinedChapterAgentEdit { paragraphIndex: number; translatedText: string; }
export async function chatWithRefinedChapterAgent(taskId: string, chapterId: string, input: { message: string; mode: RefinedChapterAgentMode; paragraphIndices?: number[]; history?: Array<{ role: 'user' | 'assistant'; content: string }> }): Promise<{ reply: string; mode: RefinedChapterAgentMode; appliedParagraphIndices: number[]; proposedEdits: RefinedChapterAgentEdit[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}/agent-chat`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function approveRefinedChapterAgentEdits(taskId: string, chapterId: string, input: { mode: Exclude<RefinedChapterAgentMode, 'read'>; edits: RefinedChapterAgentEdit[] }): Promise<{ appliedParagraphIndices: number[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}/agent-edits/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function refinedTaskAction(taskId: string, action: 'advance' | 'pause' | 'resume' | 'restore'): Promise<void> { await requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/${action}`, { method: 'POST' }); }
export async function resolveRefinedReview(taskId: string, reviewId: string, resolution: RefinedReviewResolution, resolutionNote?: string): Promise<void> { await requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/reviews/${encodeURIComponent(reviewId)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resolution, ...(resolutionNote ? { resolutionNote } : {}) }) }); }
export async function deleteRefinedTask(taskId: string): Promise<void> { await requestVoid(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' }); }
export async function retryRefinedFailedSegments(taskId: string, chapterId?: string, paragraphIndex?: number): Promise<void> { await requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/retry-failed`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(chapterId ? { chapterId } : {}), ...(paragraphIndex !== undefined ? { paragraphIndex } : {}) }) }); }
export async function fetchRefinedPurgeStatus(taskId: string): Promise<{ canPurge: boolean; remainingDays: number; deletedAt: string | null }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/purge-status`); }
export async function purgeRefinedTask(taskId: string): Promise<void> { await requestVoid(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/purge`, { method: 'DELETE' }); }
export function refinedExportUrl(taskId: string, format: LibraryExportFormat, mode: TranslationExportMode, includeIncomplete: boolean): string { return `/api/refined-translations/tasks/${encodeURIComponent(taskId)}/export/${format}?mode=${mode}&includeIncomplete=${includeIncomplete}`; }

async function requestVoid(url: string, init?: RequestInit): Promise<void> {
  const response = await fetch(url, init);

  if (!response.ok) {
    throw await buildRequestError(response, `Request failed with status ${response.status}`);
  }
}

async function buildRequestError(response: Response, fallbackMessage: string): Promise<Error> {
  try {
    const payload = (await response.json()) as { message?: string };
    return new Error(payload.message ?? fallbackMessage);
  } catch {
    return new Error(fallbackMessage);
  }
}

export interface BrowserCapturePairingView {
  id: string;
  name: string;
  createdAt: string;
  lastConnectedAt: string | null;
  revokedAt: string | null;
}

export interface BrowserCaptureAuditView {
  id: string;
  taskId: string | null;
  sourceId: string;
  novelId: string;
  phase: 'task' | 'metadata' | 'catalog' | 'chapter';
  targetUrl: string;
  origin: string;
  status: 'succeeded' | 'failed' | 'aborted';
  failureReason: string | null;
  startedAt: string;
  completedAt: string;
  chapterIds: string[];
}

export async function fetchBrowserCaptureStatus(): Promise<{ connected: boolean; pairingId: string | null; pendingRequests: number }> {
  return requestJson('/api/control/browser/status');
}

export async function createBrowserPairingToken(): Promise<{ token: string; expiresAt: string }> {
  return requestJson('/api/control/browser/pairing-token', { method: 'POST' });
}

export async function fetchBrowserPairings(): Promise<{ pairings: BrowserCapturePairingView[] }> {
  return requestJson('/api/control/browser/pairings');
}

export async function fetchBrowserCaptureAudits(limit = 20): Promise<{ audits: BrowserCaptureAuditView[] }> {
  return requestJson(`/api/control/browser/audits?limit=${limit}`);
}

export async function revokeBrowserPairing(pairingId: string): Promise<void> {
  await requestVoid(`/api/control/browser/pairings/${encodeURIComponent(pairingId)}`, { method: 'DELETE' });
}

export async function controlBrowserTask(taskId: string, action: 'pause' | 'continue' | 'abort'): Promise<ControlTaskPayload> {
  return requestJson(`/api/control/tasks/${encodeURIComponent(taskId)}/browser-control`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action }),
  });
}

export async function createManualLibraryNovel(title: string): Promise<LibraryNovelDetailPayload['novel']> {
  const payload = await requestJson<{ novel: LibraryNovelDetailPayload['novel'] }>('/api/library/manual-novels', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  });
  return payload.novel;
}

export async function updateManualLibraryMetadata(novelId: string, input: { title: string; author: string; description: string; tags: string[] }): Promise<{ changed: boolean; novel: LibraryNovelDetailPayload['novel'] }> {
  return requestJson(`/api/library/novels/manual/${encodeURIComponent(novelId)}/metadata`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}

export async function saveManualLibraryChapter(novelId: string, input: { chapterId?: string; title: string; volumeTitle?: string | null; content: string; assets?: Array<{ id: string; mimeType: string; base64: string }> }): Promise<{ changed: boolean; chapter: LibraryChapterDetailPayload }> {
  const chapterId = input.chapterId;
  return requestJson(`/api/library/novels/manual/${encodeURIComponent(novelId)}/chapters${chapterId ? `/${encodeURIComponent(chapterId)}` : ''}`, {
    method: chapterId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
}

export async function deleteManualLibraryChapter(novelId: string, chapterId: string): Promise<void> {
  await requestVoid(`/api/library/novels/manual/${encodeURIComponent(novelId)}/chapters/${encodeURIComponent(chapterId)}`, { method: 'DELETE' });
}

export async function reorderManualLibraryChapters(novelId: string, chapterIds: string[]): Promise<void> {
  await requestVoid(`/api/library/novels/manual/${encodeURIComponent(novelId)}/chapters/order`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chapterIds }) });
}

export async function moveLibraryNovelToTrash(sourceId: string, novelId: string): Promise<void> { await requestVoid(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/trash`, { method: 'POST' }); }
export async function restoreLibraryNovelFromTrash(sourceId: string, novelId: string): Promise<void> { await requestVoid(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/restore`, { method: 'POST' }); }
export type TrashedNovel = LibraryNovelSummaryPayload['novels'][number] & { purgeStatus: { canPurge: boolean; remainingDays: number; deletedAt: string | null } };
export async function fetchTrashedLibraryNovels(): Promise<{ novels: TrashedNovel[] }> { return requestJson('/api/library/trash'); }
export async function fetchLibraryNovelPurgeStatus(sourceId: string, novelId: string): Promise<{ canPurge: boolean; remainingDays: number; deletedAt: string | null }> { return requestJson(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/purge-status`); }
export async function purgeLibraryNovel(sourceId: string, novelId: string): Promise<void> { await requestVoid(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/purge`, { method: 'DELETE' }); }
export interface ManualVolume { title: string; sortIndex: number; chapterCount: number; }
export async function fetchManualLibraryVolumes(novelId: string): Promise<ManualVolume[]> { return (await requestJson<{ volumes: ManualVolume[] }>(`/api/library/novels/manual/${encodeURIComponent(novelId)}/volumes`)).volumes; }
export async function createManualLibraryVolume(novelId: string, title: string): Promise<ManualVolume> { return (await requestJson<{ volume: ManualVolume }>(`/api/library/novels/manual/${encodeURIComponent(novelId)}/volumes`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) })).volume; }
export async function renameManualLibraryVolume(novelId: string, title: string, nextTitle: string): Promise<void> { await requestVoid(`/api/library/novels/manual/${encodeURIComponent(novelId)}/volumes/${encodeURIComponent(title)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: nextTitle }) }); }
export async function deleteManualLibraryVolume(novelId: string, title: string): Promise<number> { return (await requestJson<{ deletedChapters: number }>(`/api/library/novels/manual/${encodeURIComponent(novelId)}/volumes/${encodeURIComponent(title)}`, { method: 'DELETE' })).deletedChapters; }
export interface LibraryVersion { version: number; title: string; author?: string; description?: string; tags?: string[]; content?: string; createdAt: string; }
export async function fetchLibraryMetadataVersions(sourceId: string, novelId: string): Promise<LibraryVersion[]> { return (await requestJson<{ versions: LibraryVersion[] }>(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/versions/metadata`)).versions; }
export async function fetchLibraryChapterVersions(sourceId: string, novelId: string, chapterId: string): Promise<LibraryVersion[]> { return (await requestJson<{ versions: LibraryVersion[] }>(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/chapters/${encodeURIComponent(chapterId)}/versions`)).versions; }
export async function restoreLibraryMetadataVersion(sourceId: string, novelId: string, version: number): Promise<void> { await requestJson(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/versions/metadata/${version}/restore`, { method: 'POST' }); }
export async function restoreLibraryChapterVersion(sourceId: string, novelId: string, chapterId: string, version: number): Promise<void> { await requestJson(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/chapters/${encodeURIComponent(chapterId)}/versions/${version}/restore`, { method: 'POST' }); }
export interface MetadataSyncPreview { current: { title: string; author: string; description: string; tags: string[] }; remote: { title: string; author: string; description: string; tags: string[] }; changedFields: Array<'title' | 'author' | 'description' | 'tags'>; }
export async function previewLibraryMetadataSync(sourceId: string, novelId: string): Promise<MetadataSyncPreview> { return requestJson(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/metadata-sync`, { method: 'POST' }); }
export async function applyLibraryMetadataSync(sourceId: string, novelId: string, input: Partial<Pick<MetadataSyncPreview['remote'], 'title' | 'author' | 'description' | 'tags'>>): Promise<void> { await requestJson(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/metadata-sync`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }); }
export async function refetchLibraryChapter(sourceId: string, novelId: string, chapterId: string): Promise<{ changed: boolean }> { return requestJson(`/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/chapters/${encodeURIComponent(chapterId)}/refetch`, { method: 'POST' }); }

function libraryTranslationUrl(sourceId: string, novelId: string) {
  return `/api/library/novels/${encodeURIComponent(sourceId)}/${encodeURIComponent(novelId)}/translate`;
}
export function fetchTermCorrections(sourceId: string, novelId: string): Promise<{ changes: import('../../server/contracts/term-correction').TermChange[]; corrections: import('../../server/contracts/term-correction').TermCorrection[] }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-corrections`);
}
export function previewTermCorrection(sourceId: string, novelId: string, changeId: string, chapterIds?: string[]): Promise<{ correction: import('../../server/contracts/term-correction').TermCorrection }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-corrections/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ changeId, chapterIds }) });
}
export function suggestTermCorrection(sourceId: string, novelId: string, id: string, targetId: string): Promise<{ correction: import('../../server/contracts/term-correction').TermCorrection }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-corrections/${encodeURIComponent(id)}/suggest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetId }) });
}
export function applyTermCorrection(sourceId: string, novelId: string, id: string, targetIds: string[], undo = false): Promise<{ correction: import('../../server/contracts/term-correction').TermCorrection }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-corrections/${encodeURIComponent(id)}/apply`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ targetIds, undo }) });
}
export async function fetchLibraryProcessing(sourceId: string, novelId: string): Promise<{ settings: import('../../server/contracts/library-processing').ProcessingSettings; legacyAutoTranslate?: boolean; jobs: import('../../server/contracts/library-processing').ProcessingJobView[] }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId).replace(/\/translate$/, '')}/processing`);
}
export async function saveLibraryProcessing(sourceId: string, novelId: string, settings: import('../../server/contracts/library-processing').ProcessingSettings) {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId).replace(/\/translate$/, '')}/processing`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings) });
}
export async function controlLibraryProcessing(sourceId: string, novelId: string, jobId: string, action: 'pause' | 'resume' | 'cancel') {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId).replace(/\/translate$/, '')}/processing/${encodeURIComponent(jobId)}/control`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }) });
}
export async function fetchLibraryTermExtraction(sourceId: string, novelId: string): Promise<{ run: StoredTermExtractionRun | null }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-extraction`);
}
export async function fetchLibraryTermTranslation(sourceId: string, novelId: string): Promise<{ run: StoredTermTranslationRun | null }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-translation`);
}
export async function startLibraryTermTranslation(sourceId: string, novelId: string): Promise<{ run: StoredTermTranslationRun }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-translation`, { method: 'POST' });
}
export async function cancelLibraryTermTranslation(sourceId: string, novelId: string): Promise<{ run: StoredTermTranslationRun | null }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-translation/cancel`, { method: 'POST' });
}
export async function startLibraryTermExtraction(sourceId: string, novelId: string, options: import("../../server/contracts/chapter-processing").ExtractionOptions = {}): Promise<{ run: StoredTermExtractionRun }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-extraction`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options) });
}
export async function cancelLibraryTermExtraction(sourceId: string, novelId: string): Promise<{ run: StoredTermExtractionRun | null }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/term-extraction/cancel`, { method: 'POST' });
}
export async function bulkUpdateLibraryTermStatus(sourceId: string, novelId: string, termIds: string[], status: TranslationTermStatus): Promise<LibraryTranslationTermsPayload> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/terms/bulk-status`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ termIds, status }) });
}
export async function fetchLibraryTranslationProfile(sourceId: string, novelId: string): Promise<{ translation: TranslationProfile }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/profile`);
}
export async function updateLibraryTranslationProfile(sourceId: string, novelId: string, input: TranslationProfileInput): Promise<{ translation: TranslationProfile }> {
  return requestJson(`${libraryTranslationUrl(sourceId, novelId)}/profile`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}

/** Merge the latest local source snapshot and optionally import matching refined translations. */
export async function syncRefinedSource(taskId: string, input: { reuseTaskId?: string }): Promise<{ task: RefinedTask; summary: { addedChapters: number; updatedChapters: number; preservedSegments: number; reusedSegments: number; pendingSegments: number; metadataChanged: boolean } }> {
  return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/sync-source`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}

export async function reopenRefinedParagraph(taskId: string, chapterId: string, paragraphIndex: number, fromScratch = false): Promise<void> {
  await requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/chapters/${encodeURIComponent(chapterId)}/segments/${paragraphIndex}/reopen`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromScratch }) });
}

export async function refinedAgentAction(taskId: string, action: string, body: unknown = {}): Promise<{ agent: import('../../server/contracts/refined-agent').AgentState }> {
  return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/agent/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}
export async function fetchRefinedAgentCompletion(taskId: string): Promise<{ issues: string[] }> { return requestJson(`/api/refined-translations/tasks/${encodeURIComponent(taskId)}/agent/completion`); }

export async function fetchRefinedAgentSkills(): Promise<{ skills: import('../../server/contracts/refined-agent').AgentSkill[] }> { return requestJson('/api/refined-translations/agent-skills'); }
export async function saveRefinedAgentSkills(skills: import('../../server/contracts/refined-agent').AgentSkill[]): Promise<{ skills: import('../../server/contracts/refined-agent').AgentSkill[] }> { return requestJson('/api/refined-translations/agent-skills', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ skills }) }); }
