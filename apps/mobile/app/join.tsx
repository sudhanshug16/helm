import { useCallback, useEffect, useState } from "react";
import { ScrollView, Text } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Constants from "expo-constants";
import { useLocalSearchParams, useRouter } from "expo-router";
import type { HubInvite } from "@helm/protocol";
import { BackHeader, Button, Feedback, Field, Panel, useUi } from "../src/components/ui";
import { changePod, errorText, usePods } from "../src/lib/helm";
import { HubJoin } from "../src/lib/hub-join";

/** `helm://join?link=…`, from the page a QR code or an invite opens. Any web page can open this, so the person is asked first. */
export default function JoinScreen() {
  const s = useUi();
  const router = useRouter();
  const { pod } = usePods();
  const { link } = useLocalSearchParams<{ link?: string }>();
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<{ join: HubJoin; invite: HubInvite }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  const run = useCallback(async (task: () => Promise<void>) => {
    setBusy(true);
    setError(undefined);
    try { await task(); } catch (reason) { setError(errorText(reason)); } finally { setBusy(false); }
  }, []);
  const read = useCallback((raw: string) => run(async () => {
    setAsked(undefined);
    const join = new HubJoin(raw);
    setAsked({ join, invite: await join.read() });
  }), [run]);
  useEffect(() => { if (link) { setText(link); void read(link); } }, [link, read]);

  const join = () => run(async () => {
    if (!asked) return;
    const { url, token, name } = await asked.join.join(Constants.deviceName ?? "Phone");
    await changePod(() => pod.addPod(url, token, name, true));
    router.replace("/chat");
  });

  return (
    <SafeAreaView style={s.safe} edges={["top", "left", "right"]}>
      <BackHeader title="Join your company" />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}>
        <Panel>
          {asked ? (
            <>
              <Text style={s.subheading}>Join {asked.invite.hubName}?</Text>
              <Text style={s.body}>At {asked.join.host}, as {asked.invite.name || asked.invite.email}. Join only if you know this address.</Text>
              <Button tone="primary" label={error ? "Try again" : "Join"} loading={busy} onPress={() => void join()} />
            </>
          ) : (
            <>
              <Text style={s.body}>On a computer where you use Helm, open Settings, then Helm Hub, then Add a device. Point this phone's camera at the code. Or paste the link you were sent.</Text>
              <Field label="Invite link" placeholder="https://hub.example.com/join#…" value={text} onChangeText={setText} autoCapitalize="none" autoCorrect={false} keyboardType="url" />
              <Button tone="primary" label="Continue" loading={busy} disabled={!text.trim()} onPress={() => void read(text)} />
            </>
          )}
          <Feedback text={error} error />
        </Panel>
      </ScrollView>
    </SafeAreaView>
  );
}
