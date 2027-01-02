// FontAwesome, silent to a screen reader (./hidden).
import type { ComponentProps } from 'react';
import Icon from '@expo/vector-icons/FontAwesome';
import { unheard } from './hidden';

export default function FontAwesome(props: ComponentProps<typeof Icon>) {
  return <Icon {...unheard(props.accessibilityLabel)} {...props} />;
}
