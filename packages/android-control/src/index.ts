import { requireOptionalNativeModule } from "expo-modules-core";
import { Platform } from "react-native";
import { createAndroidControl, type NativeAndroidControl } from "./adapter";

export type * from "./types";

export const androidControl = createAndroidControl(
  Platform.OS,
  () => requireOptionalNativeModule<NativeAndroidControl>("HelmAndroidControl"),
);

export default androidControl;
