import type { TaskPriority, TaskStatus } from "@helm/protocol";
import Svg, { Circle, Line, Path, Polyline, Rect } from "react-native-svg";
import { useThemeColors } from "../../lib/theme";

/**
 * Unified SVG icons using Helm desktop's Lucide stroke geometry (24x24 viewBox,
 * 1.75 stroke, round caps/joins) plus desktop's exact task status & priority glyphs.
 * Works identically on iOS, Android, and Web via `react-native-svg`.
 */
export type IconName =
  | "alert-circle"
  | "alert-triangle"
  | "apps"
  | "archive"
  | "archive-restore"
  | "arrow-down"
  | "arrow-right"
  | "arrow-up"
  | "arrow-up-right"
  | "bell"
  | "board"
  | "book-open"
  | "calendar"
  | "camera"
  | "chats"
  | "check"
  | "check-circle"
  | "chevron-down"
  | "chevron-left"
  | "chevron-right"
  | "chevron-up"
  | "clock"
  | "close"
  | "company"
  | "computer"
  | "copy"
  | "download"
  | "edit"
  | "external-link"
  | "eye"
  | "eye-off"
  | "file-text"
  | "files"
  | "filter"
  | "flag"
  | "globe"
  | "image"
  | "inbox"
  | "info"
  | "key"
  | "layers"
  | "link"
  | "list-todo"
  | "lock"
  | "memory"
  | "mic"
  | "mic-off"
  | "minus"
  | "moon"
  | "more"
  | "more-vertical"
  | "palette"
  | "paperclip"
  | "pause"
  | "phone"
  | "pin"
  | "play"
  | "plus"
  | "qr"
  | "refresh"
  | "retry"
  | "search"
  | "send"
  | "settings"
  | "share"
  | "shield"
  | "skills"
  | "sparkles"
  | "star"
  | "stop"
  | "sun"
  | "terminal"
  | "trash"
  | "undo"
  | "upload"
  | "voice"
  | "wifi-off"
  | "wrench";

export interface IconProps {
  name: IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
}

export function Icon({ name, size = 20, color, strokeWidth = 1.75 }: IconProps) {
  const c = useThemeColors();
  const stroke = color ?? c.text;
  const p = {
    stroke,
    strokeWidth,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    fill: "none" as const,
  };

  const renderPaths = () => {
    switch (name) {
      case "chats":
        return <Path {...p} d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />;
      case "board":
        return (
          <>
            <Rect {...p} x="3" y="3" width="18" height="18" rx="2" />
            <Path {...p} d="M8 7v7" />
            <Path {...p} d="M12 7v4" />
            <Path {...p} d="M16 7v9" />
          </>
        );
      case "apps":
        return (
          <>
            <Rect {...p} x="3" y="3" width="7" height="7" rx="1.5" />
            <Rect {...p} x="14" y="3" width="7" height="7" rx="1.5" />
            <Rect {...p} x="14" y="14" width="7" height="7" rx="1.5" />
            <Rect {...p} x="3" y="14" width="7" height="7" rx="1.5" />
          </>
        );
      case "settings":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="3" />
            <Path {...p} d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
          </>
        );
      case "chevron-left":
        return <Path {...p} d="m15 18-6-6 6-6" />;
      case "chevron-right":
        return <Path {...p} d="m9 18 6-6-6-6" />;
      case "chevron-down":
        return <Path {...p} d="m6 9 6 6 6-6" />;
      case "chevron-up":
        return <Path {...p} d="m18 15-6-6-6 6" />;
      case "arrow-up":
      case "send":
        return (
          <>
            <Path {...p} d="m5 12 7-7 7 7" />
            <Path {...p} d="M12 19V5" />
          </>
        );
      case "arrow-down":
        return (
          <>
            <Path {...p} d="M12 5v14" />
            <Path {...p} d="m19 12-7 7-7-7" />
          </>
        );
      case "arrow-right":
        return (
          <>
            <Path {...p} d="M5 12h14" />
            <Path {...p} d="m12 5 7 7-7 7" />
          </>
        );
      case "arrow-up-right":
        return (
          <>
            <Path {...p} d="M7 7h10v10" />
            <Path {...p} d="M7 17 17 7" />
          </>
        );
      case "close":
        return (
          <>
            <Path {...p} d="M18 6 6 18" />
            <Path {...p} d="m6 6 12 12" />
          </>
        );
      case "plus":
        return (
          <>
            <Path {...p} d="M5 12h14" />
            <Path {...p} d="M12 5v14" />
          </>
        );
      case "minus":
        return <Path {...p} d="M5 12h14" />;
      case "check":
        return <Path {...p} d="M20 6 9 17l-5-5" />;
      case "check-circle":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="9.5" />
            <Path {...p} d="m9 12 2 2 4-4" />
          </>
        );
      case "search":
        return (
          <>
            <Circle {...p} cx="11" cy="11" r="7.5" />
            <Path {...p} d="m20.5 20.5-4.2-4.2" />
          </>
        );
      case "more":
        return (
          <>
            <Circle cx="5" cy="12" r="1.5" fill={stroke} />
            <Circle cx="12" cy="12" r="1.5" fill={stroke} />
            <Circle cx="19" cy="12" r="1.5" fill={stroke} />
          </>
        );
      case "more-vertical":
        return (
          <>
            <Circle cx="12" cy="5" r="1.5" fill={stroke} />
            <Circle cx="12" cy="12" r="1.5" fill={stroke} />
            <Circle cx="12" cy="19" r="1.5" fill={stroke} />
          </>
        );
      case "filter":
        return (
          <>
            <Line {...p} x1="4" y1="6" x2="20" y2="6" />
            <Line {...p} x1="7" y1="12" x2="17" y2="12" />
            <Line {...p} x1="10" y1="18" x2="14" y2="18" />
          </>
        );
      case "refresh":
        return (
          <>
            <Path {...p} d="M21 12a9 9 0 1 1-2.64-6.36L21 8" />
            <Path {...p} d="M21 3v5h-5" />
          </>
        );
      case "retry":
      case "undo":
        return (
          <>
            <Path {...p} d="M3 12a9 9 0 1 0 3-6.7L3 8" />
            <Path {...p} d="M3 3v5h5" />
          </>
        );
      case "mic":
        return (
          <>
            <Rect {...p} x="9" y="2.5" width="6" height="11" rx="3" />
            <Path {...p} d="M19 10v1a7 7 0 0 1-14 0v-1" />
            <Line {...p} x1="12" y1="18" x2="12" y2="21.5" />
          </>
        );
      case "mic-off":
        return (
          <>
            <Line {...p} x1="2" y1="2" x2="22" y2="22" />
            <Path {...p} d="M18.89 13.23A7.12 7.12 0 0 0 19 12v-2" />
            <Path {...p} d="M5 10v2a7 7 0 0 0 12 5" />
            <Path {...p} d="M15 9.34V5a3 3 0 0 0-5.68-1.33" />
            <Path {...p} d="M9 9v3a3 3 0 0 0 5.12 2.12" />
            <Line {...p} x1="12" y1="19" x2="12" y2="22" />
          </>
        );
      case "stop":
        return <Rect x="6.5" y="6.5" width="11" height="11" rx="2" fill={stroke} />;
      case "play":
        return <Path {...p} d="M6.5 4.75 19 12 6.5 19.25V4.75Z" />;
      case "pause":
        return (
          <>
            <Rect {...p} x="6" y="4.5" width="4" height="15" rx="1" />
            <Rect {...p} x="14" y="4.5" width="4" height="15" rx="1" />
          </>
        );
      case "paperclip":
        return <Path {...p} d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />;
      case "copy":
        return (
          <>
            <Rect {...p} x="9" y="9" width="12" height="12" rx="2" />
            <Path {...p} d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </>
        );
      case "edit":
        return <Path {...p} d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />;
      case "archive":
        return (
          <>
            <Rect {...p} x="2" y="3" width="20" height="5" rx="1" />
            <Path {...p} d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
            <Path {...p} d="M10 12h4" />
          </>
        );
      case "archive-restore":
        return (
          <>
            <Rect {...p} x="2" y="3" width="20" height="5" rx="1" />
            <Path {...p} d="M4 8v11a2 2 0 0 0 2 2h2" />
            <Path {...p} d="M20 8v11a2 2 0 0 1-2 2h-2" />
            <Path {...p} d="m9 15 3-3 3 3" />
            <Path {...p} d="M12 12v9" />
          </>
        );
      case "trash":
        return (
          <>
            <Path {...p} d="M3 6h18" />
            <Path {...p} d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
            <Path {...p} d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
          </>
        );
      case "link":
        return (
          <>
            <Path {...p} d="M9 17H7A5 5 0 0 1 7 7h2" />
            <Path {...p} d="M15 7h2a5 5 0 1 1 0 10h-2" />
            <Line {...p} x1="8" y1="12" x2="16" y2="12" />
          </>
        );
      case "external-link":
        return (
          <>
            <Path {...p} d="M15 3h6v6" />
            <Path {...p} d="M10 14 21 3" />
            <Path {...p} d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
          </>
        );
      case "eye":
        return (
          <>
            <Path {...p} d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
            <Circle {...p} cx="12" cy="12" r="3" />
          </>
        );
      case "eye-off":
        return (
          <>
            <Path {...p} d="M9.88 9.88a3 3 0 1 0 4.24 4.24" />
            <Path {...p} d="M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68" />
            <Path {...p} d="M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61" />
            <Line {...p} x1="2" y1="2" x2="22" y2="22" />
          </>
        );
      case "lock":
        return (
          <>
            <Rect {...p} x="3" y="11" width="18" height="11" rx="2" />
            <Path {...p} d="M7 11V7a5 5 0 0 1 10 0v4" />
          </>
        );
      case "key":
        return (
          <>
            <Circle {...p} cx="7.5" cy="15.5" r="5" />
            <Path {...p} d="m21 2-9.6 9.6" />
            <Path {...p} d="m15.5 7.5 3 3L22 7l-3-3" />
          </>
        );
      case "shield":
        return <Path {...p} d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />;
      case "terminal":
        return (
          <>
            <Polyline {...p} points="4 17 10 11 4 5" />
            <Line {...p} x1="12" y1="19" x2="20" y2="19" />
          </>
        );
      case "wrench":
        return <Path {...p} d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76Z" />;
      case "file-text":
        return (
          <>
            <Path {...p} d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2Z" />
            <Polyline {...p} points="14 2 14 8 20 8" />
            <Line {...p} x1="16" y1="13" x2="8" y2="13" />
            <Line {...p} x1="16" y1="17" x2="8" y2="17" />
          </>
        );
      case "globe":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="9.5" />
            <Path {...p} d="M2.5 12h19" />
            <Path {...p} d="M12 2.5a15.3 15.3 0 0 1 4 9.5 15.3 15.3 0 0 1-4 9.5 15.3 15.3 0 0 1-4-9.5 15.3 15.3 0 0 1 4-9.5Z" />
          </>
        );
      case "image":
        return (
          <>
            <Rect {...p} x="3" y="3" width="18" height="18" rx="2" />
            <Circle {...p} cx="9" cy="9" r="2" />
            <Path {...p} d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
          </>
        );
      case "camera":
        return (
          <>
            <Path {...p} d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3Z" />
            <Circle {...p} cx="12" cy="13" r="3" />
          </>
        );
      case "alert-circle":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="9.5" />
            <Line {...p} x1="12" y1="8" x2="12" y2="12.5" />
            <Circle cx="12" cy="16" r="1" fill={stroke} />
          </>
        );
      case "alert-triangle":
        return (
          <>
            <Path {...p} d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
            <Line {...p} x1="12" y1="9" x2="12" y2="13.5" />
            <Circle cx="12" cy="17" r="1" fill={stroke} />
          </>
        );
      case "info":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="9.5" />
            <Line {...p} x1="12" y1="16" x2="12" y2="12" />
            <Circle cx="12" cy="8.5" r="1" fill={stroke} />
          </>
        );
      case "clock":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="9.5" />
            <Polyline {...p} points="12 7 12 12 15.5 14" />
          </>
        );
      case "calendar":
        return (
          <>
            <Rect {...p} x="3" y="4" width="18" height="18" rx="2" />
            <Line {...p} x1="16" y1="2" x2="16" y2="6" />
            <Line {...p} x1="8" y1="2" x2="8" y2="6" />
            <Line {...p} x1="3" y1="10" x2="21" y2="10" />
          </>
        );
      case "sparkles":
        return (
          <>
            <Path {...p} d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3L12 3Z" />
          </>
        );
      case "voice":
        return (
          <>
            <Line {...p} x1="4" y1="10" x2="4" y2="14" />
            <Line {...p} x1="8" y1="6" x2="8" y2="18" />
            <Line {...p} x1="12" y1="3" x2="12" y2="21" />
            <Line {...p} x1="16" y1="7" x2="16" y2="17" />
            <Line {...p} x1="20" y1="10" x2="20" y2="14" />
          </>
        );
      case "memory":
        return (
          <>
            <Path {...p} d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96.44 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 1.98-3A2.5 2.5 0 0 1 9.5 2Z" />
            <Path {...p} d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96.44 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-1.98-3A2.5 2.5 0 0 0 14.5 2Z" />
          </>
        );
      case "files":
        return <Path {...p} d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />;
      case "company":
        return (
          <>
            <Path {...p} d="M6 22V4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v18Z" />
            <Path {...p} d="M6 12H4a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h2" />
            <Path {...p} d="M18 9h2a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2" />
            <Path {...p} d="M10 6h4" />
            <Path {...p} d="M10 10h4" />
            <Path {...p} d="M10 14h4" />
            <Path {...p} d="M10 18h4" />
          </>
        );
      case "computer":
        return (
          <>
            <Path {...p} d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.28 2.55a1 1 0 0 1-.9 1.45H3.62a1 1 0 0 1-.9-1.45L4 16" />
          </>
        );
      case "phone":
        return (
          <>
            <Rect {...p} x="5" y="2" width="14" height="20" rx="2" />
            <Line {...p} x1="12" y1="18" x2="12.01" y2="18" />
          </>
        );
      case "skills":
      case "layers":
        return (
          <>
            <Path {...p} d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
            <Path {...p} d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
            <Path {...p} d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
          </>
        );
      case "book-open":
        return (
          <>
            <Path {...p} d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z" />
            <Path {...p} d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z" />
          </>
        );
      case "sun":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="4" />
            <Path {...p} d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
          </>
        );
      case "moon":
        return <Path {...p} d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />;
      case "palette":
        return (
          <>
            <Circle {...p} cx="12" cy="12" r="9.5" />
            <Path {...p} d="M12 2.5v19" />
            <Path d="M12 2.5a9.5 9.5 0 0 1 0 19Z" fill={stroke} />
          </>
        );
      case "qr":
        return (
          <>
            <Rect {...p} x="3" y="3" width="6" height="6" rx="1" />
            <Rect {...p} x="15" y="3" width="6" height="6" rx="1" />
            <Rect {...p} x="3" y="15" width="6" height="6" rx="1" />
            <Path {...p} d="M15 15h2v2h-2zM19 19h2v2h-2zM19 15h2M15 19h2" />
          </>
        );
      case "download":
        return (
          <>
            <Path {...p} d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <Polyline {...p} points="7 10 12 15 17 10" />
            <Line {...p} x1="12" y1="15" x2="12" y2="3" />
          </>
        );
      case "upload":
        return (
          <>
            <Path {...p} d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <Polyline {...p} points="17 8 12 3 7 8" />
            <Line {...p} x1="12" y1="3" x2="12" y2="15" />
          </>
        );
      case "share":
        return (
          <>
            <Path {...p} d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
            <Polyline {...p} points="16 6 12 2 8 6" />
            <Line {...p} x1="12" y1="2" x2="12" y2="15" />
          </>
        );
      case "wifi-off":
        return (
          <>
            <Line {...p} x1="2" y1="2" x2="22" y2="22" />
            <Path {...p} d="M8.5 16.5a5 5 0 0 1 7 0" />
            <Path {...p} d="M2 8.82a15 15 0 0 1 4.17-2.65" />
            <Path {...p} d="M10.66 5c4.01-.36 8.14.9 11.34 3.76" />
            <Path {...p} d="M16.85 11.25a10 10 0 0 1 2.22 1.68" />
            <Path {...p} d="M5 13a10 10 0 0 1 5.24-2.76" />
            <Circle cx="12" cy="20" r="1" fill={stroke} />
          </>
        );
      case "inbox":
        return (
          <>
            <Polyline {...p} points="22 12 16 12 14 15 10 15 8 12 2 12" />
            <Path {...p} d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" />
          </>
        );
      case "flag":
        return (
          <>
            <Path {...p} d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z" />
            <Line {...p} x1="4" y1="22" x2="4" y2="15" />
          </>
        );
      case "list-todo":
        return (
          <>
            <Rect {...p} x="3" y="5" width="6" height="6" rx="1" />
            <Path {...p} d="m3 17 2 2 4-4" />
            <Path {...p} d="M13 6h8M13 12h8M13 18h8" />
          </>
        );
      case "bell":
        return (
          <>
            <Path {...p} d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
            <Path {...p} d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </>
        );
      case "pin":
        return (
          <>
            <Line {...p} x1="12" y1="17" x2="12" y2="22" />
            <Path {...p} d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z" />
          </>
        );
      case "star":
        return <Path {...p} d="m12 2 3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2Z" />;
    }
  };

  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" accessible={false}>
      {renderPaths()}
    </Svg>
  );
}

/**
 * Linear-style progress ring for task status — matches desktop `apps/desktop/src/components/TaskGlyphs.tsx`.
 */
export function TaskStatusIcon({ status, size = 16 }: { status: TaskStatus; size?: number }) {
  const c = useThemeColors();
  const meta: Record<TaskStatus, { color: string; fill: number; dashed?: boolean; solid?: "check" | "x" | "pause" }> = {
    backlog: { color: c.subtle, fill: 0, dashed: true },
    working: { color: c.accent, fill: 0.5 },
    needs_decision: { color: c.warn, fill: 0.75 },
    blocked: { color: c.danger, fill: 0, solid: "pause" },
    in_review: { color: c.accent, fill: 0.75 },
    parked: { color: c.subtle, fill: 0, solid: "pause" },
    ready: { color: c.ok, fill: 1 },
    shipped: { color: c.muted, fill: 1, solid: "check" },
    archived: { color: c.subtle, fill: 1, solid: "x" },
  };
  const m = meta[status] ?? meta.backlog;
  const circ = 2 * Math.PI * 2.5;
  return (
    <Svg width={size} height={size} viewBox="0 0 14 14" fill="none" accessible={false}>
      {m.solid === "check" || m.solid === "x" ? (
        <>
          <Circle cx="7" cy="7" r="6.25" fill={m.color} />
          {m.solid === "check" ? (
            <Path d="M4.4 7.2 6.2 9l3.4-3.8" stroke={c.canvas} strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" />
          ) : (
            <Path d="m5 5 4 4M9 5 5 9" stroke={c.canvas} strokeWidth={1.5} strokeLinecap="round" />
          )}
        </>
      ) : (
        <>
          <Circle cx="7" cy="7" r="6" stroke={m.color} strokeWidth={1.5} strokeDasharray={m.dashed ? "2.1 1.7" : undefined} />
          {m.fill > 0 ? (
            <Circle
              cx="7"
              cy="7"
              r="2.5"
              stroke={m.color}
              strokeWidth={5}
              fill="none"
              strokeDasharray={`${m.fill * circ} ${circ}`}
              rotation={-90}
              origin="7, 7"
            />
          ) : null}
          {m.solid === "pause" ? (
            <Path d="M5.8 4.9v4.2M8.2 4.9v4.2" stroke={m.color} strokeWidth={1.5} strokeLinecap="round" />
          ) : null}
        </>
      )}
    </Svg>
  );
}

/**
 * Signal-bar priority glyph — matches desktop `apps/desktop/src/components/TaskGlyphs.tsx`.
 */
export function TaskPriorityIcon({ priority, size = 14 }: { priority: TaskPriority; size?: number }) {
  const c = useThemeColors();
  if (priority === "urgent") {
    return (
      <Svg width={size} height={size} viewBox="0 0 14 14" fill="none" accessible={false}>
        <Rect x="1" y="1" width="12" height="12" rx="3" fill={c.danger} />
        <Path d="M7 3.8v3.9" stroke={c.canvas} strokeWidth={1.6} strokeLinecap="round" />
        <Circle cx="7" cy="10" r="0.95" fill={c.canvas} />
      </Svg>
    );
  }
  const level = priority === "high" ? 3 : priority === "normal" ? 2 : 1;
  return (
    <Svg width={size} height={size} viewBox="0 0 14 14" fill="none" accessible={false}>
      {[0, 1, 2].map((bar) => (
        <Rect
          key={bar}
          x={2 + bar * 3.6}
          y={9 - bar * 3}
          width="2.4"
          height={3 + bar * 3}
          rx="0.8"
          fill={bar < level ? c.muted : c.lineStrong}
        />
      ))}
    </Svg>
  );
}
