import { StyleSheet } from 'react-native';
import { BorderRadius, FontSize, Spacing, themedStyles } from '@/constants/Theme';

export const styles = themedStyles((Theme) => StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: Spacing.md,
    marginTop: Spacing.xl,
  },
  muted: {
    color: Theme.textMuted,
    fontSize: FontSize.sm,
    flexShrink: 1,
  },
  mutedLink: {
    color: Theme.textMuted,
    fontSize: FontSize.sm,
    textDecorationLine: 'underline',
  },
  link: {
    color: Theme.accentAmber,
    fontSize: FontSize.sm,
    fontWeight: '600',
  },
  card: {
    marginTop: Spacing.xl,
    padding: Spacing.lg,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt,
    gap: Spacing.sm,
  },
  label: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.textMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  host: {
    fontSize: FontSize.lg,
    fontWeight: '700',
    color: Theme.text,
  },
  warn: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.accentAmber,
  },
  input: {
    backgroundColor: Theme.inputBg,
    borderWidth: 1,
    borderColor: Theme.inputBorder,
    borderRadius: BorderRadius.lg,
    paddingHorizontal: Spacing.lg,
    paddingVertical: Spacing.md,
    fontSize: FontSize.md,
    color: Theme.text,
  },
  error: {
    fontSize: FontSize.sm,
    color: Theme.red,
  },
  expired: {
    fontSize: FontSize.sm,
    fontWeight: '600',
    color: Theme.red,
  },
  actions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: Spacing.md,
    marginTop: Spacing.xs,
  },
  secondary: {
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.md,
    justifyContent: 'center',
  },
  secondaryText: {
    color: Theme.textMuted,
    fontSize: FontSize.md,
  },
  primary: {
    backgroundColor: Theme.accentAmber,
    paddingVertical: Spacing.sm,
    paddingHorizontal: Spacing.lg,
    borderRadius: BorderRadius.md,
    minWidth: 96,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: {
    color: '#fff',
    fontSize: FontSize.md,
    fontWeight: '700',
  },
  disabled: {
    opacity: 0.5,
  },
  list: {
    marginTop: Spacing.xl,
    borderRadius: BorderRadius.lg,
    borderWidth: 1,
    borderColor: Theme.borderLight,
    backgroundColor: Theme.bgAlt,
    overflow: 'hidden',
  },
  listRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: Spacing.md,
    paddingVertical: Spacing.md,
    paddingHorizontal: Spacing.lg,
  },
  listText: {
    flex: 1,
    gap: 2,
  },
  listHost: {
    fontSize: FontSize.md,
    fontWeight: '600',
    color: Theme.text,
  },
  listState: {
    fontSize: FontSize.sm,
    color: Theme.textMuted,
  },
  listActive: {
    color: Theme.accentAmber,
    fontSize: FontSize.sm,
    fontWeight: '700',
  },
}));
