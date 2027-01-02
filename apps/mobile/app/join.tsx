import { useCallback, useEffect, useState } from "react";
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import { PairExchangeResult, parsePhonePairInput, type HubInvite, type PairCodePayload } from "@helm/protocol";
import { Button, ErrorLine, Field, Icon, ScreenHeader, Text } from "../src/components/kit";
import { getPhoneDeviceName, getPhoneIdentity } from "../src/lib/device-name";
import { changePod, pod } from "../src/lib/helm";
import { HubJoin } from "../src/lib/hub-join";
import { layout, space, useThemeColors } from "../src/lib/theme";

/** One-time pairing codes/links already completed in this session (survives Android Activity recreation). */
const consumedJoinInputs = new Set<string>();

type PendingTarget =
  | { kind: "company_unverified"; join: HubJoin; raw: string }
  | { kind: "company"; join: HubJoin; invite: HubInvite }
  | { kind: "computer"; payload: PairCodePayload };

/**
 * Connect this phone by scanning a QR code or pasting a link:
 * - Company invite link (`https://<hub>/join#…` or `helm://join?link=…`)
 * - Direct one-time computer pairing link or code (`helm://pair?code=…` or `helm-pair:…`)
 * Always asks the person to confirm before exchanging the one-time ticket for this phone's own access token.
 */
export default function JoinScreen() {
  const c = useThemeColors();
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { link, code } = useLocalSearchParams<{ link?: string; code?: string }>();
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<PendingTarget>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try {
      await task();
    } catch (reason) {
      setError(reason);
    } finally {
      setBusy(false);
    }
  }, []);

  const read = useCallback(
    (raw: string) =>
      run(async () => {
        setAsked(undefined);
        const direct = parsePhonePairInput(raw);
        if (direct) {
          setAsked({ kind: "computer", payload: direct });
          return;
        }
        const join = new HubJoin(raw);
        setAsked({ kind: "company", join, invite: await join.read() });
      }),
    [run],
  );

  const inspectIncoming = useCallback((raw: string) => {
    setError(undefined);
    setAsked(undefined);
    const direct = parsePhonePairInput(raw);
    if (direct) {
      setAsked({ kind: "computer", payload: direct });
      return;
    }
    try {
      // Parse the invite URL locally only: send zero network requests until the person taps.
      const join = new HubJoin(raw);
      setAsked({ kind: "company_unverified", join, raw });
    } catch (reason) {
      setError(reason);
    }
  }, []);

  useEffect(() => {
    const incoming = code ?? link;
    if (!incoming) return;
    // Android can re-deliver the launch deep-link intent when MainActivity recreates on theme/font change.
    if (consumedJoinInputs.has(incoming) && pod.getSnapshot().url) {
      router.replace("/chat");
      return;
    }
    setText(incoming);
    inspectIncoming(incoming);
  }, [code, inspectIncoming, link, router]);

  const confirm = () =>
    run(async () => {
      if (!asked) return;
      const deviceName = getPhoneDeviceName();
      const { clientId, clientProof } = await getPhoneIdentity();
      if (asked.kind === "computer") {
        const { url, ticket, podName } = asked.payload;
        let res: Response;
        try {
          res = await fetch(`${url}/api/pair/exchange`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ticket, deviceName, kind: "phone", clientId, clientProof }),
          });
        } catch {
          throw new Error("Could not reach your computer. Make sure both are on the same network or VPN.");
        }
        const body = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
        if (!res.ok) {
          throw new Error(body?.error || "Could not connect with this pairing code. Make a new one on your computer.");
        }
        const exchanged = PairExchangeResult.parse(body);
        await changePod(() => pod.addPod(url, exchanged.token, exchanged.podName || podName, true));
        const incoming = code ?? link;
        if (incoming) consumedJoinInputs.add(incoming);
        router.replace("/chat");
        return;
      }
      if (asked.kind === "company_unverified") return;
      const { url, token, name } = await asked.join.join(deviceName, { clientId, clientProof });
      await changePod(() => pod.addPod(url, token, name, true));
      const incoming = code ?? link;
      if (incoming) consumedJoinInputs.add(incoming);
      router.replace("/chat");
    });

  const computerHost = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url;
    }
  };

  return (
    <SafeAreaView style={[styles.safe, { backgroundColor: c.canvas }]} edges={["top", "left", "right", "bottom"]}>
      <ScreenHeader back title="Connect" />
      <KeyboardAvoidingView style={styles.safe} behavior={Platform.OS === "ios" ? "padding" : undefined}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={[styles.scrollContent, { paddingBottom: space.xxl + insets.bottom }]}
        >
          <View style={styles.inner}>
            {asked?.kind === "company_unverified" ? (
              <View style={styles.block}>
                <Icon name="company" size={28} color={c.accent} />
                <Text variant="title" weight="semibold">
                  Check invite from {asked.join.host}?
                </Text>
                <Text variant="body" tone="muted">
                  Nothing has been sent to {asked.join.host} yet. Continue only if you know this address.
                </Text>
                <Button
                  tone="primary"
                  fullWidth
                  label={error ? "Try again" : "Continue"}
                  loading={busy}
                  onPress={() => void read(asked.raw)}
                />
                <Button tone="ghost" fullWidth label="Use a different link" onPress={() => { setAsked(undefined); setError(undefined); }} />
              </View>
            ) : asked?.kind === "company" ? (
              <View style={styles.block}>
                <Icon name="company" size={28} color={c.accent} />
                <Text variant="title" weight="semibold">
                  Join {asked.invite.hubName}?
                </Text>
                <Text variant="body" tone="muted">
                  At {asked.join.host}, as {asked.invite.name || asked.invite.email}. Join only if you know this address.
                </Text>
                <Button
                  tone="primary"
                  fullWidth
                  label={error ? "Try again" : "Join"}
                  loading={busy}
                  onPress={() => void confirm()}
                />
                <Button tone="ghost" fullWidth label="Use a different link" onPress={() => { setAsked(undefined); setError(undefined); }} />
              </View>
            ) : asked?.kind === "computer" ? (
              <View style={styles.block}>
                <Icon name="computer" size={28} color={c.accent} />
                <Text variant="title" weight="semibold">
                  Connect to {asked.payload.podName || computerHost(asked.payload.url)}?
                </Text>
                <Text variant="body" tone="muted">
                  Your chats, work, and memory will connect to{" "}
                  {asked.payload.podName
                    ? `${asked.payload.podName} (${computerHost(asked.payload.url)})`
                    : computerHost(asked.payload.url)}
                  . Connect only if this is your computer.
                </Text>
                <Button
                  tone="primary"
                  fullWidth
                  label={error ? "Try again" : "Connect"}
                  loading={busy}
                  onPress={() => void confirm()}
                />
                <Button tone="ghost" fullWidth label="Use a different link" onPress={() => { setAsked(undefined); setError(undefined); }} />
              </View>
            ) : (
              <View style={styles.block}>
                <Text variant="body" tone="muted">
                  On your computer, open Settings › Computers › Add phone. Scan the QR code with your camera, or paste the link below.
                </Text>
                <Field
                  label="Pairing or invite link"
                  placeholder="Paste link from your computer"
                  value={text}
                  onChangeText={setText}
                  autoCapitalize="none"
                  autoCorrect={false}
                  onClear={() => setText("")}
                />
                <Button
                  tone="primary"
                  fullWidth
                  label="Continue"
                  loading={busy}
                  disabled={!text.trim()}
                  onPress={() => void read(text)}
                />
              </View>
            )}

            <ErrorLine error={error} />
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: {
    flex: 1,
  },
  scrollContent: {
    paddingHorizontal: space.gutter,
    paddingTop: space.md,
    paddingBottom: space.xxl,
  },
  inner: {
    width: "100%",
    maxWidth: layout.maxContentWidth,
    alignSelf: "center",
    gap: space.md,
  },
  block: {
    gap: space.md,
  },
});
