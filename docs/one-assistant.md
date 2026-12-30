# One assistant in Helm

## Where to start

Use **Chat** for everyday requests. Start a side chat for work you want to revisit, like invoicing or offer letters. Naming it Builder helps you find it again. Its history stays with that conversation. A name never changes permissions or selects a model.

On desktop, **Ask Helm** and **Cmd+J** on Mac or **Ctrl+J** on Windows and Linux open the same floating composer. Existing custom shortcuts are respected. Change the shortcut under **Settings → Dictation** if another app uses it. Dictate & Paste still types into another app.

Type or dictate in the composer. It opens with what you were looking at attached: the name of the app or page, the text on screen and a screenshot. Click **×** on that context to ask without it, or **Point at screen** to attach one region or supported screen element instead. Escape during selection brings back the draft and the earlier context. Nothing is sent until you press Enter, and closing the composer deletes the screenshot. The first message starts a side chat and follow-ups in the same window continue there.

## How projects work

Try asking in Chat, “For our Austin outreach campaign, review last week’s replies and draft the next follow-ups.” Helm can look up an existing Outreach project or create one for continuing work. A quick unrelated question can stay in the same chat. No project selection is required.

A chat can draw on several projects over time. Each background request can carry one project and a specific brief. The worker gets its own transcript, the relevant working memory and the brief. The parent transcript is not copied wholesale. The model decides which work to delegate and which details belong in the brief. Ordinary work runs without interruption. Before a high-impact action (sending email or Slack, posting publicly, merging, force-pushing, deleting outside the project, spending money) Helm asks you plainly in the chat unless a habit in **Settings → Habits** allows it; reply "yes" and it goes ahead.

Expand **View work** in the originating chat to inspect progress, answer a question or stop a run. Open the background conversation separately for a closer look. The result comes back to the original conversation automatically. Background conversations stay out of the regular chat list. Opening a project shows its Board tasks and up to five recent handoffs from loaded conversations.

## Attention and privacy

Over a window of the Helm app itself, such as setup or the clip recorder, the composer opens without any context. For other apps on a Mac, their text needs the Accessibility permission and screenshots need Screen Recording. Ask Helm never asks for either on its own; without them it shares the app name and whatever else is available. On Linux with Wayland, other apps are not captured automatically because every capture would open a system picker. Password fields are left out of the captured text, but a screenshot shows whatever was visible.

The desktop app can show an in-app notice for a reply to your request while you are elsewhere. Quiet Time suppresses routine completion notices. Background runs never send their own completion notice. Blockers return to the originating conversation. Requests for secure input keep their existing controls.

## Implementation and limits

- The main model can call `helm_project_list`, `helm_project_create` and `helm_handoff`. Each handoff creates a Thread and an AgentRun through AgentRuntime. Responses are posted without waking another run. Nested handoffs are disabled. When the owner wants to continue somewhere else, `helm_thread_create` with a brief starts an ordinary chat that never reports back. A handoff becomes one when a person writes in it, or through `helm_thread_detach`.
- General, builder and browser are instructions for a task. They share the existing account configuration. The browser worker can call only browser tools through Helm. Native harnesses have their own tool controls.
- Routing happens at the beginning of a turn. The main model chooses the handoff skill and effort. Ordinary chat uses the configured model and simple effort rules. Browser work requests GPT Terra with priority service on standard OpenAI and Codex configurations. Availability depends on the account. Other configurations keep their model.
- Existing roles are retained for configuration, policy and stored conversations. Model and cost details remain available for diagnostics. The new handoff path uses the shared transcript and run controls.
- Background history is retained for inspection. Automatic archival, continuous supervision, and user-facing scheduled tasks remain future work. Existing Studio execution paths still need a separate runtime migration.
