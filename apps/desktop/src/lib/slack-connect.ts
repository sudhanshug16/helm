/**
 * Connect Slack from Helm's Settings in Ardia. The page starts nothing: Helm's plugin sees the person's click on the
 * button itself (`[data-helm-slack-connect]`, `plugin/helm/src/page-theme.ts`), reads their Slack session from an open
 * Slack tab and hands it to helmd. This only waits for the answer, which has workspace names and no tokens.
 */
export type SlackConnectResult =
  | { workspaces: { teamId: string; name?: string; domain?: string }[] }
  | { needSignin: true }
  | { error: string };

export function slackAnswer(timeoutMs = 60_000): Promise<SlackConnectResult> {
  return new Promise((resolve) => {
    const done = (result: SlackConnectResult) => { clearTimeout(timer); window.removeEventListener("message", hear); resolve(result); };
    const hear = (event: MessageEvent) => {
      const answer = event.source === window && event.origin === window.location.origin ? event.data?.helmSlack as SlackConnectResult | undefined : undefined;
      if (answer) done(answer);
    };
    const timer = setTimeout(() => done({ error: "Helm didn't answer. Press Connect once more. If that doesn't help, check that Helm is on in Ardia's Settings › Plugins." }), timeoutMs);
    window.addEventListener("message", hear);
  });
}
