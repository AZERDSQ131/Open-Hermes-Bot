import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { BackIcon } from './Icons';
import { Ambient } from './Ambient';
import { Glass } from '../glass';
import { useAppNavigation } from '../nav';
import { C, createStyles } from '../theme';

/**
 * A page pushed from the settings: the way back, its name, and nothing else
 * above the content. The bar floats on a pane of glass over the room the app
 * keeps behind every screen.
 */
export function Page({
  title,
  children,
  right,
}: {
  title: string;
  children: ReactNode;
  right?: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  const navigation = useAppNavigation();

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <Ambient />
      <Glass tone="chrome" radius={18} style={styles.nav}>
        <Pressable
          style={styles.navIcon}
          onPress={() => navigation.goBack()}
          accessibilityLabel="Back"
        >
          <BackIcon />
        </Pressable>
        <Text style={styles.title}>{title}</Text>
        <View style={styles.right}>{right}</View>
      </Glass>
      {children}
    </View>
  );
}

const styles = createStyles({
  root: { flex: 1, backgroundColor: C.bg },
  nav: {
    height: 47,
    marginTop: 6,
    marginHorizontal: 9,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 7,
  },
  navIcon: { width: 30, height: 30, alignItems: 'center', justifyContent: 'center', borderRadius: 15 },
  title: { color: C.text, fontSize: 14, fontWeight: '600', letterSpacing: -0.17 },
  right: { width: 30, alignItems: 'flex-end' },
});
