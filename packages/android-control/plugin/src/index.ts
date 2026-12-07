import type { ConfigPlugin } from "expo/config-plugins";

export interface AndroidControlPluginOptions {
  flavor?: "sideload" | "play";
}

// Expo resolves the package's CommonJS config plugin directly during prebuild.
const withHelmAndroidControl = require("../../app.plugin.js") as ConfigPlugin<AndroidControlPluginOptions | undefined>;
export default withHelmAndroidControl;
