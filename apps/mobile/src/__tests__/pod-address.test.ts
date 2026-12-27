import { expect, test } from "bun:test";
import { podSettings, streamUrl } from "../lib/pod-address";

test("pairs LAN, Tailscale, and Hub Cloud Pod (/pods/me) origins and builds stream URLs", () => {
  expect(podSettings("192.168.1.5:4242", " token ")).toEqual({ url: "http://192.168.1.5:4242", token: "token" });
  expect(streamUrl(podSettings("http://100.64.0.10:4242", "token"))).toBe("ws://100.64.0.10:4242/ws");
  expect(streamUrl(podSettings("https://helm.example", "token"))).toBe("wss://helm.example/ws");
  expect(podSettings("https://helm.noscrubs.dev/pods/me/", "hk_abc")).toEqual({
    url: "https://helm.noscrubs.dev/pods/me",
    token: "hk_abc",
  });
  expect(streamUrl(podSettings("https://helm.noscrubs.dev/pods/me", "hk_abc"))).toBe(
    "wss://helm.noscrubs.dev/pods/me/ws",
  );
});

test("rejects insecure public hosts, credentials in URLs and missing tokens", () => {
  for (const input of [
    "http://example.com", "http://100.128.0.1:4242", "http://8.8.8.8",
    "https://u:p@helm.example", "http://127.0.0.1:4242/?key=secret", "https://helm.example/redirect",
  ]) expect(() => podSettings(input, "token")).toThrow();
  expect(() => podSettings("https://helm.example", "")).toThrow();
  expect(() => podSettings("https://helm.example", "two words")).toThrow();
});
