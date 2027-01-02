import { MarkdownText, type MarkdownTextProps } from "./MarkdownText";

/**
 * Web & unit-test implementation: delegates directly to the pure-JS `MarkdownText`.
 * On Android/iOS, Metro resolves `NativeMarkdownText.native.tsx` (`react-native-enriched-markdown`).
 */
export function NativeMarkdownText(props: MarkdownTextProps) {
  return <MarkdownText {...props} />;
}
