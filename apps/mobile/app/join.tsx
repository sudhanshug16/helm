import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter } from "expo-router";
import { PairExchangeResult, parsePhonePairInput, type HubInvite, type PairCodePayload } from "@helm/protocol";
import { BackHeader, Button, Feedback, Field, Panel, useUi } from "../src/components/ui";
import { getPhoneDeviceName, getPhoneIdentity } from "../src/lib/device-name";
import { changePod, errorText, usePods } from "../src/lib/helm";
import { HubJoin } from "../src/lib/hub-join";

type PendingTarget =
  | { kind: "company"; join: HubJoin; invite: HubInvite }
  | { kind: "computer"; payload: PairCodePayload };

/**
 * Connect this phone by scanning a QR code or pasting a link:
 * - Company invite link (`https://<hub>/join#…` or `helm://join?link=…`)
 * - Direct one-time computer pairing link or code (`helm://pair?code=…` or `helm-pair:…`)
 * Always asks the person to confirm before exchanging the one-time ticket for this phone's own access token.
 */
export default function JoinScreen() {
  const s = useUi();
  const router = useRouter();
  const { pod } = usePods();
  const { link, code } = useLocalSearchParams<{ link?: string; code?: string }>();
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<PendingTarget>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try { await task(); } catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
  }, []);

  const read = useCallback((raw: string) => run(async () => {
    setAsked(undefined);
    const direct = parsePhonePairInput(raw);
    if (direct) {
      setAsked({ kind: "computer", payload: direct });
      return;
    }
    const join = new HubJoin(raw);
    setAsked({ kind: "company", join, invite: await join.read() });
  }), [run]);

  useEffect(() => {
    const incoming = code ?? link;
    if (incoming) {
      setText(incoming);
      void read(incoming);
    }
  }, [code, link, read]);

  const confirm = () => run(async () => {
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
      router.replace("/chat");
      return;
    }
    const { url, token, name } = await asked.join.join(deviceName, { clientId, clientProof });
    await changePod(() => pod.addPod(url, token, name, true));
    router.replace("/chat");
  });

  const computerHost = (url: string) => {
    try { return new URL(url).host; } catch { return url; }
  };

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Connect your computer" />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}>
        <Panel>
          {asked?.kind === "company" ? (
            <>
              <Text style={s.subheading}>Join {asked.invite.hubName}?</Text>
              <Text style={s.body}>At {asked.join.host}, as {asked.invite.name || asked.invite.email}. Join only if you know this address.</Text>
              <Button tone="primary" label={error ? "Try again" : "Join"} loading={busy} onPress={() => void confirm()} />
            </>
          ) : asked?.kind === "computer" ? (
            <>
              <Text style={s.subheading}>Connect to {asked.payload.podName || computerHost(asked.payload.url)}?</Text>
              <Text style={s.body}>
                Your chats, work, and memory will connect to {asked.payload.podName ? `${asked.payload.podName} (${computerHost(asked.payload.url)})` : computerHost(asked.payload.url)}. Connect only if this is your computer.
              </Text>
              <Button tone="primary" label={error ? "Try again" : "Connect"} loading={busy} onPress={() => void confirm()} />
            </>
          ) : (
            <>
              <Text style={s.body}>
                On your computer, open Settings › Computers › Add phone. Point this phone&apos;s camera at the QR code and tap the link — or paste the pairing link below.
              </Text>
              <Field
                label="Pairing or invite link"
                placeholder="Paste link from your computer"
                value={text}
                onChangeText={setText}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
              />
              <Button tone="primary" label="Continue" loading={busy} disabled={!text.trim()} onPress={() => void read(text)} />
            </>
          )}
          <Feedback text={error} error />
        </Panel>
      </ScrollView>
    </SafeAreaView>
  );
}
