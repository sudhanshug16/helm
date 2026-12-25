// helm-mac-panel: a tiny dependency-free Node-API addon that stops Helm's floating macOS panels
// (Point & Ask, Dictation Pill, notification banners, Clips camera bubble) from activating Helm.
//
// Electron 45's `BrowserWindow({ type: "panel" })` is an `ElectronNSPanel`, which subclasses
// `NSWindow` (not `NSPanel`) and only fakes `-styleMask` to include
// `NSWindowStyleMaskNonactivatingPanel`. On macOS 26+ the WindowServer never sees that flag, so a
// click on the panel activates the whole app and raises Helm's main window over Chrome / Slack /
// Terminal (electron/electron#53889). `-[NSWindow _setPreventsActivation:YES]` restores the
// non-activating behaviour while keeping clicks, drags and keyboard input working.
//
//   setPreventsActivation(nativeHandle: Buffer, prevents = true): boolean
//   frontmostAppName(): string | undefined
//
// `nativeHandle` is `BrowserWindow#getNativeWindowHandle()` (on macOS an 8-byte `NSView*`, the
// content view). Returns true when the private selector was applied, false otherwise. Never throws.
//
// `frontmostAppName` is the localized name of the app that receives key events, read in-process so the
// Dictation hotkey does not wait for `osascript`. Undefined when there is none. Never throws.
//
// Built by `scripts/prepare-sidecar.ts` (macOS only) without node-gyp or Node headers:
//   clang++ -O2 -std=c++17 -ObjC++ -fobjc-arc -bundle -undefined dynamic_lookup
//     -target arm64-apple-macos13.0 -framework Cocoa -o resources/bin/helm-mac-panel.node helm-mac-panel.mm
// The Node-API symbols resolve against Electron at load time (`-undefined dynamic_lookup`).
//
// The Node-API declarations below are copied verbatim from Node's `js_native_api_types.h`,
// `js_native_api.h` and `node_api.h` (ABI-stable, NAPI_VERSION 8). Compile with
// `-DHELM_NAPI_ABI_CHECK -include node_api.h` to have the compiler verify every prototype against
// the real headers (see `src/__tests__/mac-panel.test.ts`). Without Objective-C (Linux ABI checks)
// the Cocoa half is stubbed out: the functions return false / undefined.

#include <stddef.h>
#include <stdint.h>
#include <string.h>

extern "C" {

#ifndef HELM_NAPI_ABI_CHECK
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef enum {
  napi_undefined, napi_null, napi_boolean, napi_number, napi_string,
  napi_symbol, napi_object, napi_function, napi_external, napi_bigint,
} napi_valuetype;
typedef enum {
  napi_ok, napi_invalid_arg, napi_object_expected, napi_string_expected, napi_name_expected,
  napi_function_expected, napi_number_expected, napi_boolean_expected, napi_array_expected,
  napi_generic_failure, napi_pending_exception, napi_cancelled, napi_escape_called_twice,
  napi_handle_scope_mismatch, napi_callback_scope_mismatch, napi_queue_full, napi_closing,
  napi_bigint_expected, napi_date_expected, napi_arraybuffer_expected,
  napi_detachable_arraybuffer_expected, napi_would_deadlock, napi_no_external_buffers_allowed,
  napi_cannot_run_js,
} napi_status;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
#endif

napi_status napi_get_cb_info(napi_env env, napi_callback_info cbinfo, size_t* argc, napi_value* argv,
                             napi_value* this_arg, void** data);
napi_status napi_is_buffer(napi_env env, napi_value value, bool* result);
napi_status napi_get_buffer_info(napi_env env, napi_value value, void** data, size_t* length);
napi_status napi_typeof(napi_env env, napi_value value, napi_valuetype* result);
napi_status napi_get_value_bool(napi_env env, napi_value value, bool* result);
napi_status napi_get_boolean(napi_env env, bool value, napi_value* result);
napi_status napi_create_string_utf8(napi_env env, const char* str, size_t length, napi_value* result);
napi_status napi_create_function(napi_env env, const char* utf8name, size_t length, napi_callback cb,
                                 void* data, napi_value* result);
napi_status napi_set_named_property(napi_env env, napi_value object, const char* utf8name, napi_value value);

}  // extern "C"

#if defined(__APPLE__) && defined(__OBJC__)
#import <Cocoa/Cocoa.h>
#import <objc/message.h>

static bool HelmApplyPreventsActivation(void* raw, bool prevents) {
  if (raw == nullptr || ![NSThread isMainThread]) return false;
  bool applied = false;
  @autoreleasepool {
    @try {
      NSView* view = (__bridge NSView*)raw;
      if ([view isKindOfClass:[NSView class]]) {
        NSWindow* window = [view window];
        SEL sel = NSSelectorFromString(@"_setPreventsActivation:");
        if (window != nil && [window respondsToSelector:sel]) {
          // A typed cast is required: calling the variadic `objc_msgSend` directly is wrong on arm64.
          ((void (*)(id, SEL, BOOL))objc_msgSend)(window, sel, prevents ? YES : NO);
          applied = true;
        }
      }
    } @catch (NSException* exception) {
      applied = false;
    }
  }
  return applied;
}

// AppKit may refresh `frontmostApplication` only when the main run loop turns (documented for the related
// `runningApplications`). Electron's main thread runs that loop between events, so it is not pumped here. A
// switch still in flight at the hotkey can at worst name the previous app, which only hints at the tone.
static napi_value HelmCreateFrontmostAppName(napi_env env) {
  if (![NSThread isMainThread]) return nullptr;
  napi_value result = nullptr;
  @autoreleasepool {
    @try {
      const char* name = [[[[NSWorkspace sharedWorkspace] frontmostApplication] localizedName] UTF8String];
      if (name != nullptr && napi_create_string_utf8(env, name, strlen(name), &result) != napi_ok) result = nullptr;
    } @catch (NSException* exception) {
      result = nullptr;
    }
  }
  return result;
}
#elif defined(HELM_MAC_PANEL_TEST_STUB)
// Linux/CI loader tests only: "applies" for one sentinel handle so the argument checks are observable.
static bool HelmApplyPreventsActivation(void* raw, bool prevents) {
  return raw == reinterpret_cast<void*>(static_cast<uintptr_t>(0x0123456789abcdefULL)) && prevents;
}
static napi_value HelmCreateFrontmostAppName(napi_env env) {
  napi_value result = nullptr;
  return napi_create_string_utf8(env, "Stub App", 8, &result) == napi_ok ? result : nullptr;
}
#else
static bool HelmApplyPreventsActivation(void*, bool) { return false; }
static napi_value HelmCreateFrontmostAppName(napi_env) { return nullptr; }
#endif

static napi_value HelmSetPreventsActivation(napi_env env, napi_callback_info info) {
  bool applied = false;
  size_t argc = 2;
  napi_value argv[2] = {nullptr, nullptr};
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) == napi_ok && argc >= 1) {
    bool is_buffer = false;
    void* data = nullptr;
    size_t length = 0;
    bool prevents = true;
    bool valid = napi_is_buffer(env, argv[0], &is_buffer) == napi_ok && is_buffer &&
                 napi_get_buffer_info(env, argv[0], &data, &length) == napi_ok && data != nullptr &&
                 length == sizeof(void*);
    if (valid && argc >= 2) {
      napi_valuetype type = napi_undefined;
      if (napi_typeof(env, argv[1], &type) != napi_ok) valid = false;
      else if (type == napi_boolean) valid = napi_get_value_bool(env, argv[1], &prevents) == napi_ok;
      else valid = type == napi_undefined;
    }
    if (valid) {
      void* raw = nullptr;
      memcpy(&raw, data, sizeof(void*));  // Buffer memory is not guaranteed to be pointer-aligned.
      applied = HelmApplyPreventsActivation(raw, prevents);
    }
  }
  napi_value result = nullptr;
  napi_get_boolean(env, applied, &result);
  return result;
}

// A null return is `undefined` in JavaScript.
static napi_value HelmFrontmostAppName(napi_env env, napi_callback_info) { return HelmCreateFrontmostAppName(env); }

static napi_value HelmInit(napi_env env, napi_value exports) {
  napi_value fn = nullptr;
  if (napi_create_function(env, "setPreventsActivation", static_cast<size_t>(-1) /* NAPI_AUTO_LENGTH */,
                           HelmSetPreventsActivation, nullptr, &fn) == napi_ok) {
    napi_set_named_property(env, exports, "setPreventsActivation", fn);
  }
  if (napi_create_function(env, "frontmostAppName", static_cast<size_t>(-1), HelmFrontmostAppName, nullptr, &fn) == napi_ok) {
    napi_set_named_property(env, exports, "frontmostAppName", fn);
  }
  return exports;
}

// Exact expansion of `NAPI_MODULE(NODE_GYP_MODULE_NAME, HelmInit)` from node_api.h (NAPI_MODULE_VERSION 1,
// NAPI_VERSION 8): symbol-based registration, which replaced the deprecated `napi_module_register`.
extern "C" {
__attribute__((visibility("default"))) int32_t node_api_module_get_api_version_v1(void) { return 8; }
__attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports);
}
napi_value napi_register_module_v1(napi_env env, napi_value exports) { return HelmInit(env, exports); }
