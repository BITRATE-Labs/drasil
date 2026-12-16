'use client';

import { IconButton } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { WorkspaceIcon, type WorkspaceIconName } from './WorkspaceIcon';
import styles from './IconAction.module.css';

export function IconAction({
  label,
  icon,
  onClick,
  className = '',
  inDialog = false,
}: {
  readonly label: string;
  readonly icon: WorkspaceIconName;
  readonly onClick: () => void;
  readonly className?: string;
  readonly inDialog?: boolean;
}) {
  const classes = [styles.icon, className].join(' ');
  // A portaled tooltip lives below a native modal and consumes its first Escape.
  if (inDialog)
    return (
      <IconButton
        type="button"
        title={label}
        aria-label={label}
        className={classes}
        onClick={onClick}
      >
        <WorkspaceIcon name={icon} size={16} />
      </IconButton>
    );
  return (
    <Tooltip>
      <TooltipTrigger
        render={<IconButton type="button" />}
        className={classes}
        aria-label={label}
        onClick={onClick}
      >
        <WorkspaceIcon name={icon} size={16} />
      </TooltipTrigger>
      <TooltipContent className={styles.hint} sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}
