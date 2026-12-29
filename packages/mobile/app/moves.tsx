// Every move of sessions between machines, the phone twin of the web's
// settings/migrate list. A session's banner opens it when its move is one of several.
import { Stack } from 'expo-router';
import { MoveBatches } from '@/components/session/MoveBatches';
import { useT } from '@codecast/web/hooks/useI18n';

export default function MovesScreen() {
  const t = useT();
  return (
    <>
      <Stack.Screen options={{ title: t('Moves') }} />
      <MoveBatches />
    </>
  );
}
