import { ActionIcon, Tooltip } from '@mantine/core';

interface ReaderFabBarProps {
  items: Array<{
    key: string;
    label: string;
    ariaLabel: string;
    onClick: () => void;
    accent?: boolean;
  }>;
}

export function ReaderFabBar({ items }: ReaderFabBarProps) {
  return (
    <div className="reader-tools" role="toolbar" aria-label="阅读器快捷操作">
      {items.map((item) => (
        <Tooltip key={item.key} label={item.label} position="left" withArrow>
          <ActionIcon
            variant={item.accent ? 'filled' : 'light'}
            color={item.accent ? 'orange.5' : 'gray.4'}
            size="lg"
            radius="xl"
            aria-label={item.ariaLabel}
            onClick={item.onClick}
            style={{ boxShadow: '0 2px 8px rgba(0,0,0,0.4)' }}
          >
            {item.label.slice(0, 2)}
          </ActionIcon>
        </Tooltip>
      ))}
    </div>
  );
}
