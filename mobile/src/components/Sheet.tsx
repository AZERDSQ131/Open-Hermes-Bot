import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Animated,
  Easing,
  Modal,
  Pressable,
  View,
  type DimensionValue,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Glass } from '../glass';
import { createStyles } from '../theme';

/**
 * A sheet that covers the bottom of the window: the create form, the model
 * picker, the group details. Same grabber, same radius, same scrim as the
 * mockup.
 *
 * It is one pane of glass. The glass itself is never faded — UIKit does not
 * draw a glass view under a fractional alpha — so the pane rises the last
 * few points into place while the dim under it comes up. The dim is the part
 * that must feel immediate: it darkens two and a half times faster than the
 * sheet, so the room goes quiet before the panel is legible.
 */
const RISE_IN = 420;
const RISE_OUT = 200;
const DIM_IN = Math.round(RISE_IN / 2.5);
const DIM_OUT = Math.round(RISE_OUT / 2.5);

type SheetProps = {
  visible: boolean;
  onClose: () => void;
  children: ReactNode;
  /** The most of the window a sheet may take: it fits its content below that. */
  height?: DimensionValue;
};

export function Sheet({ visible, onClose, children, height = '90%' }: SheetProps) {
  const insets = useSafeAreaInsets();
  const rise = useRef(new Animated.Value(0)).current;
  const dim = useRef(new Animated.Value(0)).current;
  // The modal has to outlive `visible` by the length of the fade out, and so
  // does what it holds: the caller lets go of its content at once.
  const [mounted, setMounted] = useState(visible);
  const [content, setContent] = useState<ReactNode>(children);

  useEffect(() => {
    if (visible) {
      setMounted(true);
      Animated.parallel([
        Animated.timing(dim, {
          toValue: 1,
          duration: DIM_IN,
          easing: Easing.out(Easing.quad),
          useNativeDriver: true,
        }),
        Animated.timing(rise, {
          toValue: 1,
          duration: RISE_IN,
          easing: Easing.out(Easing.cubic),
          useNativeDriver: true,
        }),
      ]).start();
      return;
    }

    Animated.parallel([
      Animated.timing(dim, {
        toValue: 0,
        duration: DIM_OUT,
        easing: Easing.in(Easing.quad),
        useNativeDriver: true,
      }),
      Animated.timing(rise, {
        toValue: 0,
        duration: RISE_OUT,
        easing: Easing.in(Easing.quad),
        useNativeDriver: true,
      }),
    ]).start(({ finished }) => {
      if (finished) setMounted(false);
    });
  }, [dim, rise, visible]);

  useEffect(() => {
    if (visible) setContent(children);
  }, [children, visible]);

  if (!mounted) return null;

  return (
    <Modal
      visible
      transparent
      animationType="none"
      onRequestClose={onClose}
      statusBarTranslucent
    >
      <View style={styles.root}>
        <Pressable style={styles.scrimPress} onPress={onClose} accessibilityLabel="Close">
          <Animated.View style={[styles.scrim, { opacity: dim }]} />
        </Pressable>
        <Animated.View
          style={[
            styles.frame,
            {
              transform: [
                {
                  translateY: rise.interpolate({
                    inputRange: [0, 1],
                    outputRange: [34, 0],
                  }),
                },
              ],
            },
          ]}
        >
          <Glass
            tone="panel"
            radius={27}
            style={[styles.sheet, { maxHeight: height, paddingBottom: Math.max(insets.bottom, 10) }]}
          >
            <View style={styles.grabber} />
            {content}
          </Glass>
        </Animated.View>
      </View>
    </Modal>
  );
}

const styles = createStyles({
  root: { flex: 1, justifyContent: 'flex-end' },
  scrimPress: {
    position: 'absolute',
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
  },
  scrim: {
    flex: 1,
    backgroundColor: 'rgba(8,8,10,0.62)',
  },
  sheet: {
    paddingTop: 1,
    overflow: 'hidden',
  },
  frame: {
    marginHorizontal: 5,
    marginBottom: 5,
    shadowColor: '#000',
    shadowOpacity: 0.55,
    shadowRadius: 30,
    shadowOffset: { width: 0, height: 24 },
  },
  grabber: {
    width: 34,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#4c4c52',
    alignSelf: 'center',
    marginTop: 7,
  },
});
