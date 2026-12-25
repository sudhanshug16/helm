# Helm Android Control

This local Expo module is available in native Android builds of the Helm mobile app. Enable the corresponding capability in the app and grant access in Android settings.

- The only build flavor is `sideload` (`HELM_BUILD_FLAVOR`, the default). It includes notification listening, inline replies, intent launching, direct SMS, and the opt-in accessibility service. Rerun Android prebuild if an existing `android/` directory was generated for another flavor.
- Clients on iOS, web, and Android builds without the native module receive the unsupported capability result.

The module emits protocol-shaped notification and SMS events. Notification removals are local events and invalidate the in-memory reply handle. The Android outbox uses the OS job scheduler for opted-in background forwarding. It caps its encrypted queue at 50 events, drops entries after 24 hours, and clears pending events when a pod is replaced or forwarding is disabled.
