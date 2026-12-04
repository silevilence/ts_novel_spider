import { useState } from 'react';
import { EbookImportPanel } from './ebook-import-panel';
import {
  Alert, Badge, Button, Card, Group, Menu, Modal, Paper, ScrollArea, Select, SimpleGrid, Stack, Text, TextInput, Title, UnstyledButton,
} from '@mantine/core';
import { IconBook, IconSearch, IconArrowRight, IconDots, IconFileDownload, IconBook2, IconPlus } from '@tabler/icons-react';

import { buildTextPreview } from '../services/library-view';
import type { LibraryModel } from '../services/library-model';
import { DescriptionDialogState } from './library-shared';
import { createManualLibraryNovel, type TrashedNovel, fetchTrashedLibraryNovels, moveLibraryNovelToTrash, purgeLibraryNovel, restoreLibraryNovelFromTrash } from '../services/api';

interface LibraryListViewProps {
  model: LibraryModel;
  onOpenControl: () => void;
  onNotify: (notice: { tone: 'info' | 'success' | 'error'; title: string; message: string }) => void;
}

const LIBRARY_CARD_DESCRIPTION_LIMIT = 180;
const LIBRARY_SEARCH_EXAMPLES = [
  'name:离线冒险 tag:异世界',
  'alias:旧译名 or alias:别称',
  'name:样例 -site:syosetu18',
  'author:"测试作者" tag:书库',
];

export function LibraryListView({ model, onOpenControl, onNotify }: LibraryListViewProps) {
  const [isSearchGuideOpen, setIsSearchGuideOpen] = useState(false);
  const [descriptionDialog, setDescriptionDialog] = useState<DescriptionDialogState | null>(null);
  const [manualTitle, setManualTitle] = useState('');
  const [importOpen, setImportOpen] = useState(false);
  const [sourceFilter, setSourceFilter] = useState<string | null>(null);
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const sourceName = (novel: LibraryModel['novels'][number]) => novel.origin === 'imported' ? 'imported' : novel.sourceId;
  const filterSummary = [model.searchQuery.trim(), sourceFilter, tagFilter].filter(Boolean).join(' · ');
  const visibleNovels = model.novels.filter(novel => (!sourceFilter || sourceName(novel) === sourceFilter) && (!tagFilter || novel.metadata.tags.includes(tagFilter)));
  const [manualDialogOpen, setManualDialogOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashedNovels, setTrashedNovels] = useState<TrashedNovel[]>([]);
  const [pendingTrash, setPendingTrash] = useState<LibraryModel['novels'][number] | null>(null);
  const [trashBusy, setTrashBusy] = useState(false);
  const [trashLoading, setTrashLoading] = useState(false);
  const [trashError, setTrashError] = useState('');

  const loadTrash = async () => {
    setTrashLoading(true); setTrashError('');
    try { setTrashedNovels((await fetchTrashedLibraryNovels()).novels); }
    catch (error) { setTrashError(error instanceof Error ? error.message : '读取回收站失败。'); }
    finally { setTrashLoading(false); }
  };
  const mutateTrash = async (operation: () => Promise<void>) => {
    setTrashBusy(true); setTrashError('');
    try { await operation(); }
    catch (error) { setTrashError(error instanceof Error ? error.message : '操作失败，请重试。'); }
    finally { setTrashBusy(false); }
  };

  const totalNovels = model.libraryOverview.totalNovels;
  const downloadedChapters = model.libraryOverview.downloadedChapters;
  const pendingChapters = model.libraryOverview.pendingChapters;

  return (
    <Stack gap="md">
      <EbookImportPanel opened={importOpen} onClose={() => setImportOpen(false)} onImported={() => { void model.refresh(); }} onOpenBook={novelId => model.openNovel('manual', novelId)} />
      <Paper p="lg" radius="lg" style={{ background: 'rgba(31,21,16,0.78)', border: '1px solid rgba(168,133,96,0.18)' }}>
        <Stack gap="xs">
          <Group>
            <IconBook size={20} color="#ffd166" />
            <Text size="xs" fw={700} tt="uppercase" style={{ letterSpacing: '0.12em', color: '#ffd166' }}>
              本地书库
            </Text>
          </Group>
          <Title order={2} style={{ fontFamily: 'Alegreya, Noto Serif SC, Georgia, serif' }}>
            我的书库
          </Title>
          <Text size="sm" c="dimmed" maw={640}>
            管理采集、手动创建和导入的书籍，查看详情、阅读正文或导出文件。
          </Text>
          <Group gap="sm">
            <Badge variant="light" color="gray" size="lg">已入库 {totalNovels} 本</Badge>
            <Badge variant="light" color="green" size="lg">已采集 {downloadedChapters} 章</Badge>
            <Badge variant="light" color="yellow" size="lg">未采集 {pendingChapters} 章</Badge>
          </Group>
        </Stack>
      </Paper>

      <Group>
        <Button onClick={() => setImportOpen(true)}>导入电子书</Button>
        <TextInput
          leftSection={<IconSearch size={16} />}
          placeholder="搜索：name:作品名、tag:标签、alias:别名..."
          value={model.searchQuery}
          onChange={(e) => model.setSearchQuery(e.target.value)}
          style={{ flex: '1 1 300px', minWidth: 0 }}
        />
        <Button variant="subtle" size="compact-sm" onClick={() => setIsSearchGuideOpen((v) => !v)}>
          {isSearchGuideOpen ? '收起语法提示' : '查询语法'}
        </Button>
        <Button variant="subtle" size="compact-sm" onClick={() => model.clearSearch()} disabled={model.searchQuery.trim().length === 0}>
          清空
        </Button>
      </Group>

      {isSearchGuideOpen ? (
        <Paper p="md" radius="md" style={{ background: 'rgba(31,21,16,0.6)' }}>
          <Text size="sm" fw={600} mb="xs">查询语法提示</Text>
          <Text size="xs" c="dimmed" mb="xs">支持字段：name、alias、tag、author、site、summary。空格=同时满足，or=任意满足，- =排除。</Text>
          <Group gap="xs" wrap="wrap">
            {LIBRARY_SEARCH_EXAMPLES.map((ex) => (
              <Button key={ex} variant="subtle" size="compact-xs" onClick={() => model.setSearchQuery(ex)}>{ex}</Button>
            ))}
          </Group>
        </Paper>
      ) : null}

      <Group>
        <Button variant="light" size="compact-sm" onClick={onOpenControl}>去采集新作品</Button>
        <Button color="brand" size="compact-sm" leftSection={<IconPlus size={15} />} onClick={() => setManualDialogOpen(true)}>新建手动小说</Button>
        <Button variant="subtle" size="compact-sm" onClick={() => { setTrashOpen(true); void loadTrash(); }}>回收站</Button>
        <Button variant="subtle" size="compact-sm" onClick={() => void model.refresh()} loading={model.loading}>刷新书库</Button>
      </Group>

      <Paper p="md" radius="lg" style={{ background: 'rgba(31,21,16,0.6)', border: '1px solid rgba(168,133,96,0.12)' }}>
        <Group mb="md">
          <Select label="来源" clearable value={sourceFilter} onChange={setSourceFilter} data={[...new Set(model.novels.map(sourceName))].map(value => ({ value, label: value === 'imported' ? '导入电子书' : value === 'manual' ? '手动创建' : value }))} />
          <Select label="标签" clearable searchable value={tagFilter} onChange={setTagFilter} data={[...new Set(model.novels.flatMap(novel => novel.metadata.tags))]} />
          <Text size="sm">筛选结果 {visibleNovels.length} 本</Text>
        </Group>
        <Text size="sm" c="dimmed" mb="md">{model.errorMessage ?? `${model.novels.length} 本作品 · 支持书名、别名、标签、作者和站点组合检索`}</Text>

        {visibleNovels.length === 0 ? (
          <Stack align="center" gap="md" py="xl">
            <Text c="dimmed">{model.loading ? '正在读取书库...' : filterSummary ? `没有找到匹配「${filterSummary}」的书籍。` : model.errorMessage ? '暂时无法显示书库。' : '书库中还没有作品。'}</Text>
            {!model.loading && !model.errorMessage && (filterSummary
              ? <Button variant="light" onClick={() => { setSourceFilter(null); setTagFilter(null); model.clearSearch(); }}>清除搜索与筛选</Button>
              : <Button variant="filled" color="brand" onClick={onOpenControl}>去采集第一本作品</Button>)}
          </Stack>
        ) : (
          <SimpleGrid cols={{ base: 1, sm: 2, lg: 3 }} spacing="md">
            {visibleNovels.map((novel) => {
              const preview = buildTextPreview(novel.metadata.description, LIBRARY_CARD_DESCRIPTION_LIMIT);
              return (
                <Card key={`${novel.sourceId}-${novel.metadata.novelId}`} padding="md" radius="lg" h="auto" mih={220} style={{ display: 'flex', flexDirection: 'column' }}>
                  <Group justify="space-between" mb="xs">
                    <Badge variant="light" color="gray" size="sm">{novel.ebook ? `导入 · ${novel.ebook.format.toUpperCase()}` : novel.sourceId === 'manual' ? '手动创建' : novel.sourceId}</Badge>
                    <Menu shadow="md" width={160}>
                      <Menu.Target>
                        <Button aria-label={`管理《${novel.metadata.title}》`} variant="subtle" size="compact-xs" px={6}><IconDots size={16} /></Button>
                      </Menu.Target>
                      <Menu.Dropdown>
                        <Menu.Item leftSection={<IconArrowRight size={14} />}
                          onClick={() => model.openNovel(novel.sourceId, novel.metadata.novelId)}>
                          查看详情
                        </Menu.Item>
                        {novel.readingProgress ? (
                          <Menu.Item leftSection={<IconBook2 size={14} />}
                            onClick={() => model.openChapter(novel.sourceId, novel.metadata.novelId, novel.readingProgress!.currentChapterId)}>
                            继续阅读
                          </Menu.Item>
                        ) : null}
                        <Menu.Item color="red" onClick={() => { setTrashError(''); setPendingTrash(novel); }}>移入回收站</Menu.Item>
                      </Menu.Dropdown>
                    </Menu>
                  </Group>
                  <UnstyledButton onClick={() => model.openNovel(novel.sourceId, novel.metadata.novelId)} style={{ textAlign: 'left' }}>
                    <Title order={4} lineClamp={1} mb={4} style={{ cursor: 'pointer', transition: 'color 150ms ease' }}>{novel.metadata.title}</Title>
                  </UnstyledButton>
                  <Text size="xs" c="dimmed" mb="xs">作者：{novel.metadata.author || '未知作者'}</Text>
                  <ScrollArea.Autosize mah={80} offsetScrollbars>
                    <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>{novel.metadata.description || '暂无简介'}</Text>
                  </ScrollArea.Autosize>
                  <Group gap={4} wrap="wrap" mb="xs">
                    {novel.metadata.tags.length > 0
                      ? novel.metadata.tags.slice(0, 5).map((tag) => <Badge key={tag} variant="light" size="xs" color="blue">{tag}</Badge>)
                      : <Text size="xs" c="dimmed">无标签</Text>}
                  </Group>
                  {novel.aliases.length > 0 ? (
                    <Group gap={4} wrap="wrap" mb="xs">
                      {novel.aliases.slice(0, 2).map((a) => <Badge key={a.id} variant="outline" size="xs" color="gray">别名：{a.alias}</Badge>)}
                      {novel.aliases.length > 2 ? <Text size="xs" c="dimmed">+{novel.aliases.length - 2}</Text> : null}
                    </Group>
                  ) : null}
                  <Group gap={6}>
                    <Badge variant="light" color="green" size="sm">已采集 {novel.downloadedChapters}</Badge>
                    <Badge variant="light" color="yellow" size="sm">未采集 {novel.indexedChapters + novel.failedChapters}</Badge>
                    <Badge variant="light" color="gray" size="sm">书签 {novel.bookmarkCount}</Badge>
                  </Group>
                  {novel.readingProgress ? (
                    <Card mt="sm" padding="xs" radius="md" style={{ background: 'rgba(38,26,20,0.6)' }}>
                      <Group justify="space-between" wrap="nowrap">
                        <div><Text size="xs" c="dimmed">继续阅读</Text><Text size="xs" fw={600}>第 {novel.readingProgress.currentChapterIndex} 章</Text></div>
                        <Button variant="light" size="compact-xs" onClick={() => model.openChapter(novel.sourceId, novel.metadata.novelId, novel.readingProgress!.currentChapterId)}>继续</Button>
                      </Group>
                    </Card>
                  ) : null}
                </Card>
              );
            })}
          </SimpleGrid>
        )}
      </Paper>

      <Modal
        opened={descriptionDialog !== null}
        onClose={() => setDescriptionDialog(null)}
        title={<Text size="lg" fw={700}>{descriptionDialog?.title}</Text>}
        size="lg"
        styles={{
          content: { background: 'rgba(15,10,8,0.97)' },
          header: { background: 'rgba(15,10,8,0.97)', borderBottom: '1px solid rgba(168,133,96,0.12)' },
        }}
      >
        {descriptionDialog ? (
          <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>{descriptionDialog.text}</Text>
        ) : null}
      </Modal>

      <Modal opened={manualDialogOpen} onClose={() => setManualDialogOpen(false)} title="新建手动小说" size="sm">
        <Stack>
          <Text size="sm" c="dimmed">只需标题；后续可在详情页维护作者、简介、标签和 Markdown 正文。</Text>
          <TextInput label="标题" value={manualTitle} onChange={(event) => setManualTitle(event.currentTarget.value)} autoFocus />
          <Group justify="flex-end"><Button variant="subtle" onClick={() => setManualDialogOpen(false)}>取消</Button><Button disabled={!manualTitle.trim()} onClick={() => {
            void createManualLibraryNovel(manualTitle).then((novel) => { setManualDialogOpen(false); setManualTitle(''); model.openNovel('manual', novel.metadata.novelId); }).catch((error: unknown) => onNotify({ tone: 'error', title: '创建失败', message: error instanceof Error ? error.message : '请稍后重试。' }));
          }}>创建</Button></Group>
        </Stack>
      </Modal>

      <Modal opened={pendingTrash !== null} onClose={() => { if (!trashBusy) setPendingTrash(null); }} title="移入回收站" size="sm">
        <Stack>
          <Text>将《{pendingTrash?.metadata.title}》移入回收站？可恢复，15 天后才能永久删除。</Text>
          {trashError ? <Alert color="red">{trashError}</Alert> : null}
          <Group justify="flex-end">
            <Button variant="subtle" disabled={trashBusy} onClick={() => setPendingTrash(null)}>取消</Button>
            <Button color="red" loading={trashBusy} onClick={() => void mutateTrash(async () => {
              if (!pendingTrash) return;
              await moveLibraryNovelToTrash(pendingTrash.sourceId, pendingTrash.metadata.novelId);
              await model.refresh(); setPendingTrash(null);
              onNotify({ tone: 'success', title: '已移入回收站', message: '可在回收站恢复。' });
            })}>确认移入</Button>
          </Group>
        </Stack>
      </Modal>
      <Modal opened={trashOpen} onClose={() => { if (!trashBusy) setTrashOpen(false); }} title="书库回收站" size="lg">
        <Stack>
          {trashError ? <Alert color="red" title="操作未完成">{trashError}</Alert> : null}
          <Button variant="subtle" loading={trashLoading} disabled={trashBusy} onClick={() => void loadTrash()}>刷新回收站</Button>
          {trashLoading ? <Text role="status">正在读取回收站…</Text> : trashedNovels.length ? trashedNovels.map((novel) => (
            <Paper key={`${novel.sourceId}-${novel.metadata.novelId}`} p="sm">
              <Group justify="space-between">
                <div><Text fw={600}>{novel.metadata.title}</Text><Text size="xs" c="dimmed">{novel.ebook ? '导入电子书 · 恢复后可阅读和导出' : `${novel.sourceId} · 已移入回收站（只读）`}</Text><Text size="xs" c="dimmed">{!novel.purgeStatus ? '保留期状态未返回，请刷新回收站。' : novel.purgeStatus.canPurge ? '保留期已满，可永久删除。' : `还需保留 ${novel.purgeStatus.remainingDays} 天。`}</Text></div>
                <Group gap="xs">
                  {!novel.ebook ? <Button size="compact-xs" variant="subtle" onClick={() => { setTrashOpen(false); model.openNovel(novel.sourceId, novel.metadata.novelId); }}>查看</Button> : null}
                  <Button size="compact-xs" disabled={trashBusy} onClick={() => void mutateTrash(async () => {
                    await restoreLibraryNovelFromTrash(novel.sourceId, novel.metadata.novelId);
                    setTrashedNovels((await fetchTrashedLibraryNovels()).novels); await model.refresh();
                    onNotify({ tone: 'success', title: '已恢复小说', message: '已恢复原有定时更新与 OPDS 状态。' });
                  })}>恢复</Button>
                  <Button size="compact-xs" color="red" variant="light" disabled={trashBusy || !novel.purgeStatus?.canPurge} onClick={() => void mutateTrash(async () => {
                    if (!window.confirm(`永久删除《${novel.metadata.title}》及所有关联数据？`)) return;
                    await purgeLibraryNovel(novel.sourceId, novel.metadata.novelId);
                    setTrashedNovels((await fetchTrashedLibraryNovels()).novels);
                    onNotify({ tone: 'success', title: '已永久删除', message: '关联素材与导出制品已清理。' });
                  })}>永久删除</Button>
                </Group>
              </Group>
            </Paper>
          )) : !trashError ? <Text c="dimmed">回收站为空。</Text> : null}
        </Stack>
      </Modal>
    </Stack>
  );
}
