import { useRef } from 'react';
import { StyleSheet, View } from 'react-native';
import Svg, {
  Defs,
  LinearGradient,
  RadialGradient,
  Rect,
  Stop,
} from 'react-native-svg';

/**
 * The room the glass hangs in.
 *
 * A flat charcoal would make every pane read as a grey box; the app needs a
 * field with a little colour in it for the blur and the refraction to have
 * something to do. Four very quiet pools — the violet of a bot, the green of
 * the bridge, the blue of an unread dot, a breath of paper — over the same
 * charcoal the desktop window uses.
 *
 * Fixed, not animated: it is the wall, not a lava lamp.
 */

let rooms = 0;

const POOLS: {
  id: string;
  color: string;
  opacity: number;
  cx: string;
  cy: string;
  r: string;
}[] = [
  { id: 'violet', color: '#8b5cf6', opacity: 0.26, cx: '4%', cy: '-6%', r: '78%' },
  { id: 'green', color: '#3ecf8e', opacity: 0.13, cx: '104%', cy: '38%', r: '62%' },
  { id: 'blue', color: '#2496e8', opacity: 0.14, cx: '8%', cy: '108%', r: '68%' },
  { id: 'paper', color: '#f2efe5', opacity: 0.07, cx: '78%', cy: '-12%', r: '48%' },
];

export function Ambient() {
  const id = useRef(`room${rooms++}`).current;

  return (
    <View pointerEvents="none" style={StyleSheet.absoluteFill}>
      <Svg width="100%" height="100%">
        <Defs>
          {POOLS.map((pool) => (
            <RadialGradient
              key={pool.id}
              id={`${id}-${pool.id}`}
              cx={pool.cx}
              cy={pool.cy}
              r={pool.r}
            >
              <Stop offset="0" stopColor={pool.color} stopOpacity={pool.opacity} />
              <Stop offset="0.55" stopColor={pool.color} stopOpacity={pool.opacity * 0.35} />
              <Stop offset="1" stopColor={pool.color} stopOpacity={0} />
            </RadialGradient>
          ))}
          {/* The foot of every screen settles back into the charcoal. */}
          <LinearGradient id={`${id}-floor`} x1="0" y1="0.45" x2="0" y2="1">
            <Stop offset="0" stopColor="#1d1d1f" stopOpacity={0} />
            <Stop offset="1" stopColor="#171719" stopOpacity={0.55} />
          </LinearGradient>
        </Defs>
        <Rect x="0" y="0" width="100%" height="100%" fill="#1d1d1f" />
        {POOLS.map((pool) => (
          <Rect
            key={pool.id}
            x="0"
            y="0"
            width="100%"
            height="100%"
            fill={`url(#${id}-${pool.id})`}
          />
        ))}
        <Rect x="0" y="0" width="100%" height="100%" fill={`url(#${id}-floor)`} />
      </Svg>
    </View>
  );
}
