import {
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import {
  AccessibilityInfo,
  Platform,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { BlurView } from 'expo-blur';
import {
  GlassView,
  isGlassEffectAPIAvailable,
  isLiquidGlassAvailable,
} from 'expo-glass-effect';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';
import { C } from './theme';

/**
 * The glass of the app.
 *
 * On an iPhone running iOS 26 the glass is the system's own: a GlassView,
 * which refracts what is behind it and carries the specular edge the system
 * draws. On an older iPhone it is a BlurView, tinted and framed by hand. On
 * anything else — and whenever the person asked the system to reduce
 * transparency — it is a flat, translucent panel that still reads as a pane.
 *
 * A pane needs something behind it to be a pane: `Ambient` paints the soft
 * field of colour the screens show through, and every glass surface is
 * transparent in the middle so that field, and the content that scrolls
 * under it, can be seen.
 */

export type GlassMaterial = 'liquid' | 'blur' | 'solid';
export type GlassTone =
  | 'chrome'
  | 'panel'
  | 'card'
  | 'clear'
  | 'paper'
  | 'danger'
  | 'green';

/**
 * Whether the system has been asked to reduce transparency. One listener for
 * the whole app, read through useSyncExternalStore, so a surface does not
 * have to own a subscription of its own.
 */
let reduced = false;
let watching = false;
const listeners = new Set<() => void>();

function announce() {
  for (const listener of listeners) listener();
}

function watchTransparency() {
  if (watching) return;
  watching = true;
  void AccessibilityInfo.isReduceTransparencyEnabled()
    .then((value) => {
      if (value === reduced) return;
      reduced = value;
      announce();
    })
    .catch(() => {
      // An old runtime without the answer: the glass stays on.
    });
  AccessibilityInfo.addEventListener('reduceTransparencyChanged', (value) => {
    if (value === reduced) return;
    reduced = value;
    announce();
  });
}

function subscribe(listener: () => void) {
  watchTransparency();
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function snapshot(): GlassMaterial {
  if (reduced) return 'solid';
  if (Platform.OS !== 'ios') return 'solid';
  try {
    return isLiquidGlassAvailable() && isGlassEffectAPIAvailable() ? 'liquid' : 'blur';
  } catch {
    // Expo Go on a runtime too old to answer: the blur is still glass.
    return 'blur';
  }
}

/** The material the app is drawing with, on this device, right now. */
export function useGlassMaterial(): GlassMaterial {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** A sentence for the Appearance page: what the glass is made of here. */
export function glassSummary(material: GlassMaterial): string {
  if (material === 'liquid') return 'Liquid Glass · iOS 26';
  if (material === 'blur') return 'Frosted · this iOS';
  return Platform.OS === 'ios'
    ? 'Flat · transparency reduced'
    : 'Flat · not iOS';
}

type Tone = {
  /** What the system glass is tinted with. */
  tint: string;
  /** What is laid over the blur, or stands in for it. */
  wash: string;
  /** The colour of a solid pane, when there is no glass to be had. */
  solid: string;
  border: string;
  blur: number;
};

const TONES: Record<GlassTone, Tone> = {
  // The bars: nav, the composer's dock, the head of a list.
  chrome: {
    tint: 'rgba(22,22,26,0.45)',
    wash: 'rgba(18,18,21,0.28)',
    solid: 'rgba(30,30,34,0.92)',
    border: 'rgba(255,255,255,0.10)',
    blur: 46,
  },
  // A sheet, a panel: deeper, so the words on it stay legible.
  panel: {
    tint: 'rgba(36,36,41,0.50)',
    wash: 'rgba(26,26,30,0.50)',
    solid: 'rgba(35,35,39,0.97)',
    border: 'rgba(255,255,255,0.09)',
    blur: 60,
  },
  // A card on a page: the lightest, the field reads through it.
  card: {
    tint: 'rgba(120,120,135,0.10)',
    wash: 'rgba(255,255,255,0.035)',
    solid: 'rgba(42,42,46,0.92)',
    border: 'rgba(255,255,255,0.075)',
    blur: 26,
  },
  // A pill you put on top of other glass: almost nothing of its own.
  clear: {
    tint: 'rgba(255,255,255,0.02)',
    wash: 'rgba(255,255,255,0.05)',
    solid: 'rgba(255,255,255,0.07)',
    border: 'rgba(255,255,255,0.12)',
    blur: 18,
  },
  // The cream: a glass of its own, but the paper is what you see.
  paper: {
    tint: 'rgba(242,239,229,0.70)',
    wash: 'rgba(242,239,229,0.88)',
    solid: C.paper,
    border: 'rgba(255,255,255,0.45)',
    blur: 30,
  },
  danger: {
    tint: 'rgba(140,45,45,0.35)',
    wash: 'rgba(255,95,87,0.07)',
    solid: 'rgba(58,38,40,0.95)',
    border: 'rgba(255,120,110,0.18)',
    blur: 30,
  },
  green: {
    tint: 'rgba(40,140,100,0.35)',
    wash: 'rgba(62,207,142,0.10)',
    solid: 'rgba(38,62,53,0.95)',
    border: 'rgba(110,230,180,0.20)',
    blur: 30,
  },
};

type GlassProps = {
  children?: ReactNode;
  style?: StyleProp<ViewStyle>;
  tone?: GlassTone;
  radius?: number;
  /** The system's interactive glass: it swells under a finger. */
  interactive?: boolean;
  /** The light catching the top edge. Off for the smallest panes. */
  sheen?: boolean;
  border?: boolean;
};

export function Glass({
  children,
  style,
  tone = 'card',
  radius = 16,
  interactive = false,
  sheen = true,
  border = true,
}: GlassProps) {
  const material = useGlassMaterial();
  const pane = TONES[tone];

  return (
    <View style={[styles.root, { borderRadius: radius }, style]}>
      <View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: 'hidden' }]}
      >
        {material === 'liquid' ? (
          <GlassView
            style={StyleSheet.absoluteFill}
            glassEffectStyle="regular"
            tintColor={pane.tint}
            isInteractive={interactive}
            colorScheme="dark"
          />
        ) : null}
        {material === 'blur' ? (
          <BlurView
            intensity={pane.blur}
            tint="dark"
            style={StyleSheet.absoluteFill}
          />
        ) : null}
        <View
          style={[
            StyleSheet.absoluteFill,
            { backgroundColor: material === 'solid' ? pane.solid : pane.wash },
          ]}
        />
        {sheen ? <Sheen radius={radius} /> : null}
        {border ? (
          <View
            style={[
              StyleSheet.absoluteFill,
              styles.edge,
              { borderRadius: radius, borderColor: pane.border },
            ]}
          />
        ) : null}
      </View>
      {children}
    </View>
  );
}

let panes = 0;

/**
 * The light on a pane: bright along the top, gone by the middle, and a
 * fainter catch along the bottom edge. One gradient per pane, so two panes
 * never have to share a fill.
 */
function Sheen({ radius }: { radius: number }) {
  const id = useRef(`sheen${panes++}`).current;
  return (
    <Svg style={StyleSheet.absoluteFill} pointerEvents="none">
      <Defs>
        <LinearGradient id={id} x1="0" y1="0" x2="0.35" y2="1">
          <Stop offset="0" stopColor="#ffffff" stopOpacity={0.12} />
          <Stop offset="0.38" stopColor="#ffffff" stopOpacity={0.025} />
          <Stop offset="1" stopColor="#ffffff" stopOpacity={0} />
        </LinearGradient>
      </Defs>
      <Rect
        x="0"
        y="0"
        width="100%"
        height="100%"
        fill={`url(#${id})`}
        rx={radius}
        ry={radius}
      />
    </Svg>
  );
}

const styles = StyleSheet.create({
  root: { position: 'relative' },
  edge: { borderWidth: 1 },
});
