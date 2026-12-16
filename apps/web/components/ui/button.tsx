'use client';

import { Button } from '@base-ui/react/button';

export function IconButton(props: Button.Props) {
  return <Button data-slot="button" data-variant="ghost" data-size="icon-sm" {...props} />;
}
