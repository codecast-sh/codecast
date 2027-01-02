// Feather, silent to a screen reader (./hidden).
import type { ComponentProps } from 'react';
import Icon from '@expo/vector-icons/Feather';
import { unheard } from './hidden';

export default function Feather(props: ComponentProps<typeof Icon>) {
  return <Icon {...unheard(props.accessibilityLabel)} {...props} />;
}
