'use client';

import { Avatar as AvatarPrimitive } from '@base-ui/react/avatar';

export function Avatar({
  size = 'default',
  ...props
}: AvatarPrimitive.Root.Props & {
  size?: 'default' | 'sm' | 'lg';
}) {
  return <AvatarPrimitive.Root data-slot="avatar" data-size={size} {...props} />;
}

export function AvatarImage(props: AvatarPrimitive.Image.Props) {
  return <AvatarPrimitive.Image data-slot="avatar-image" {...props} />;
}

export function AvatarFallback(props: AvatarPrimitive.Fallback.Props) {
  return <AvatarPrimitive.Fallback data-slot="avatar-fallback" {...props} />;
}
