import { View } from "react-native";

export interface IconProps {
  size?: number;
  color: string;
  strokeWidth?: number;
}

/**
 * Unified geometric icon family for Helm mobile (iOS, Android, and Expo Web).
 * Built with plain React Native Views so icons stay sharp at every pixel density
 * with zero icon-font loading or emoji drift — matching the tab bar's visual language.
 */

export function SearchIcon({ size = 16, color, strokeWidth = 1.8 }: IconProps) {
  const lens = Math.round(size * 0.68);
  const handle = Math.round(size * 0.36);
  return (
    <View style={{ width: size, height: size, position: "relative" }} accessible={false}>
      <View
        style={{
          position: "absolute",
          top: 0.5,
          left: 0.5,
          width: lens,
          height: lens,
          borderRadius: lens / 2,
          borderWidth: strokeWidth,
          borderColor: color,
        }}
      />
      <View
        style={{
          position: "absolute",
          right: 1,
          bottom: 2.5,
          width: handle,
          height: strokeWidth,
          borderRadius: strokeWidth / 2,
          backgroundColor: color,
          transform: [{ rotate: "45deg" }],
        }}
      />
    </View>
  );
}

export function MicIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const capW = Math.round(size * 0.38);
  const capH = Math.round(size * 0.54);
  const arcW = Math.round(size * 0.68);
  const arcH = Math.round(size * 0.34);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: capW,
          height: capH,
          borderRadius: capW / 2,
          borderWidth: strokeWidth,
          borderColor: color,
          marginTop: -2,
        }}
      />
      <View
        style={{
          width: arcW,
          height: arcH,
          marginTop: -Math.round(arcH * 0.55),
          borderBottomLeftRadius: arcW / 2,
          borderBottomRightRadius: arcW / 2,
          borderWidth: strokeWidth,
          borderTopWidth: 0,
          borderColor: color,
        }}
      />
      <View style={{ width: strokeWidth, height: Math.max(2, Math.round(size * 0.14)), backgroundColor: color }} />
      <View style={{ width: Math.round(size * 0.42), height: strokeWidth, borderRadius: 1, backgroundColor: color }} />
    </View>
  );
}

export function StopIcon({ size = 14, color }: IconProps) {
  const box = Math.round(size * 0.72);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View style={{ width: box, height: box, borderRadius: 2.5, backgroundColor: color }} />
    </View>
  );
}

export function CloseIcon({ size = 14, color, strokeWidth = 1.8 }: IconProps) {
  const len = Math.round(size * 0.85);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View style={{ position: "absolute", width: len, height: strokeWidth, borderRadius: 1, backgroundColor: color, transform: [{ rotate: "45deg" }] }} />
      <View style={{ position: "absolute", width: len, height: strokeWidth, borderRadius: 1, backgroundColor: color, transform: [{ rotate: "-45deg" }] }} />
    </View>
  );
}

export function ChevronLeftIcon({ size = 18, color, strokeWidth = 2 }: IconProps) {
  const arm = Math.round(size * 0.48);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: arm,
          height: arm,
          borderLeftWidth: strokeWidth,
          borderBottomWidth: strokeWidth,
          borderColor: color,
          marginLeft: Math.round(arm * 0.35),
          transform: [{ rotate: "45deg" }],
        }}
      />
    </View>
  );
}

export function ChevronRightIcon({ size = 16, color, strokeWidth = 1.8 }: IconProps) {
  const arm = Math.round(size * 0.44);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: arm,
          height: arm,
          borderRightWidth: strokeWidth,
          borderTopWidth: strokeWidth,
          borderColor: color,
          marginRight: Math.round(arm * 0.3),
          transform: [{ rotate: "45deg" }],
        }}
      />
    </View>
  );
}

export function ChevronDownIcon({ size = 14, color, strokeWidth = 1.8 }: IconProps) {
  const arm = Math.round(size * 0.44);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: arm,
          height: arm,
          borderRightWidth: strokeWidth,
          borderBottomWidth: strokeWidth,
          borderColor: color,
          marginTop: -Math.round(arm * 0.3),
          transform: [{ rotate: "45deg" }],
        }}
      />
    </View>
  );
}

export function RefreshIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const ring = Math.round(size * 0.72);
  const tip = Math.round(size * 0.24);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: ring,
          height: ring,
          borderRadius: ring / 2,
          borderWidth: strokeWidth,
          borderColor: color,
          borderTopColor: "transparent",
          transform: [{ rotate: "35deg" }],
        }}
      />
      <View
        style={{
          position: "absolute",
          top: Math.round(size * 0.16),
          right: Math.round(size * 0.14),
          width: tip,
          height: tip,
          borderTopWidth: strokeWidth,
          borderRightWidth: strokeWidth,
          borderColor: color,
          transform: [{ rotate: "10deg" }],
        }}
      />
    </View>
  );
}

export function MoreIcon({ size = 18, color }: IconProps) {
  const dot = Math.max(3, Math.round(size * 0.17));
  return (
    <View style={{ width: size, height: size, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3 }} accessible={false}>
      <View style={{ width: dot, height: dot, borderRadius: dot / 2, backgroundColor: color }} />
      <View style={{ width: dot, height: dot, borderRadius: dot / 2, backgroundColor: color }} />
      <View style={{ width: dot, height: dot, borderRadius: dot / 2, backgroundColor: color }} />
    </View>
  );
}

export function CheckIcon({ size = 14, color, strokeWidth = 2 }: IconProps) {
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: Math.round(size * 0.65),
          height: Math.round(size * 0.36),
          borderLeftWidth: strokeWidth,
          borderBottomWidth: strokeWidth,
          borderColor: color,
          marginTop: -2,
          transform: [{ rotate: "-45deg" }],
        }}
      />
    </View>
  );
}

export function PencilIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const bodyW = Math.round(size * 0.72);
  const bodyH = Math.round(size * 0.28);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View
        style={{
          width: bodyW,
          height: bodyH,
          borderWidth: strokeWidth,
          borderColor: color,
          borderRadius: 2,
          borderBottomLeftRadius: 0,
          transform: [{ rotate: "-45deg" }],
        }}
      />
      <View
        style={{
          position: "absolute",
          left: Math.round(size * 0.14),
          bottom: Math.round(size * 0.14),
          width: Math.round(size * 0.22),
          height: strokeWidth,
          borderRadius: 1,
          backgroundColor: color,
        }}
      />
    </View>
  );
}

export function PlusIcon({ size = 16, color, strokeWidth = 2 }: IconProps) {
  const len = Math.round(size * 0.72);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View style={{ position: "absolute", width: len, height: strokeWidth, borderRadius: 1, backgroundColor: color }} />
      <View style={{ position: "absolute", width: strokeWidth, height: len, borderRadius: 1, backgroundColor: color }} />
    </View>
  );
}

export function VoiceWaveIcon({ size = 18, color, strokeWidth = 2 }: IconProps) {
  const heights = [0.35, 0.72, 1, 0.62, 0.35];
  return (
    <View style={{ width: size, height: size, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 2 }} accessible={false}>
      {heights.map((ratio, idx) => (
        <View
          key={idx}
          style={{
            width: strokeWidth,
            height: Math.max(4, Math.round(size * 0.72 * ratio)),
            borderRadius: strokeWidth / 2,
            backgroundColor: color,
          }}
        />
      ))}
    </View>
  );
}

export function BrainIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const half = Math.round(size * 0.42);
  const h = Math.round(size * 0.74);
  return (
    <View style={{ width: size, height: size, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 1 }} accessible={false}>
      <View style={{ width: half, height: h, borderRadius: half / 2, borderWidth: strokeWidth, borderColor: color }} />
      <View style={{ width: half, height: h, borderRadius: half / 2, borderWidth: strokeWidth, borderColor: color }} />
    </View>
  );
}

export function FolderIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const w = Math.round(size * 0.84);
  const h = Math.round(size * 0.62);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View style={{ width: w, alignItems: "flex-start" }}>
        <View style={{ width: Math.round(w * 0.44), height: Math.max(3, Math.round(size * 0.18)), borderTopLeftRadius: 2, borderTopRightRadius: 2, borderWidth: strokeWidth, borderBottomWidth: 0, borderColor: color }} />
        <View style={{ width: w, height: h, borderRadius: 3, borderTopLeftRadius: 0, borderWidth: strokeWidth, borderColor: color }} />
      </View>
    </View>
  );
}

export function BuildingIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const w = Math.round(size * 0.68);
  const h = Math.round(size * 0.82);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }} accessible={false}>
      <View style={{ width: w, height: h, borderRadius: 2.5, borderWidth: strokeWidth, borderColor: color, padding: 2.5, justifyContent: "space-between" }}>
        {[0, 1].map((row) => (
          <View key={row} style={{ flexDirection: "row", justifyContent: "space-between" }}>
            <View style={{ width: 2.5, height: 2.5, borderRadius: 0.5, backgroundColor: color }} />
            <View style={{ width: 2.5, height: 2.5, borderRadius: 0.5, backgroundColor: color }} />
          </View>
        ))}
      </View>
    </View>
  );
}

export function SwitchIcon({ size = 18, color, strokeWidth = 1.8 }: IconProps) {
  const len = Math.round(size * 0.7);
  return (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center", gap: 4 }} accessible={false}>
      <View style={{ width: len, height: strokeWidth, borderRadius: 1, backgroundColor: color }} />
      <View style={{ width: len, height: strokeWidth, borderRadius: 1, backgroundColor: color }} />
    </View>
  );
}
