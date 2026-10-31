import { ScrollView, Text, View } from 'react-native';
import { Page } from '../components/Page';
import { Card, Hint, Row, SectionLabel } from '../components/UI';
import { Glass, glassSummary, useGlassMaterial } from '../glass';
import { useStore } from '../store';
import { createStyles } from '../theme';

/**
 * How the app looks. The theme is dark by construction — the palette is the
 * window's own — and a page replaces the one before it without a transition,
 * so there is no motion left to switch off.
 *
 * The glass is not a choice: it is what the device can draw. This page says
 * which one is in use, and shows it.
 */
export function AppearanceScreen() {
  const { toggles } = useStore();
  const material = useGlassMaterial();

  return (
    <Page title="Appearance">
      <ScrollView contentContainerStyle={styles.body}>
        <SectionLabel>Theme</SectionLabel>
        <Card>
          <Row name="Dark" value="Only" chevron={false} />
        </Card>
        <Hint>
          Hermes Bot is dark by construction, in the window and on the phone: the same charcoal,
          the same paper bubble. No light theme exists to pick.
        </Hint>

        <SectionLabel>Glass</SectionLabel>
        <Card>
          <Row name="Material" value={glassSummary(material)} chevron={false} />
          <View style={styles.line} />
          <Row
            name="Reduce transparency"
            value={material === 'solid' ? 'Followed' : 'Not asked'}
            chevron={false}
          />
        </Card>

        <View style={styles.sample}>
          <Glass tone="clear" radius={20} style={styles.samplePane}>
            <Text style={styles.sampleTitle}>A pane of glass</Text>
            <Text style={styles.sampleCopy}>
              The room shows through it. On iOS 26 it is the system's own Liquid Glass; on an
              older iPhone it is a blur; on the web it is a flat pane.
            </Text>
          </Glass>
        </View>

        <SectionLabel>Haptics</SectionLabel>
        <Card>
          <Row name="Follows the App switch" value={toggles.haptics ? 'On' : 'Off'} chevron={false} />
        </Card>
      </ScrollView>
    </Page>
  );
}

const styles = createStyles({
  body: { paddingHorizontal: 12, paddingBottom: 24 },
  line: { height: 1, backgroundColor: 'rgba(255,255,255,0.055)' },
  sample: { marginTop: 12 },
  samplePane: { padding: 16 },
  sampleTitle: { color: '#f2f2f4', fontSize: 15, fontWeight: '600', letterSpacing: -0.2 },
  sampleCopy: { marginTop: 5, color: '#9a9aa1', fontSize: 11, lineHeight: 16 },
});
