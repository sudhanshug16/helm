import { afterEach, describe, expect, test } from "bun:test";
import { openScreen } from "./helpers/screen";
import { hapticCalls, platform, resetNative } from "./helpers/native-mocks";

const {
  darkColors,
  fontWeight,
  lightColors,
  motion,
  radius,
  space,
  typeScale,
} = await import("../lib/theme");
const { plainError, plainErrorText } = await import("../lib/plain-error");
const { hapticSelection, hapticSend, hapticSuccess, hapticWarning } = await import("../lib/haptics");
const {
  Button,
  DelayedSpinner,
  EmptyState,
  ErrorLine,
  Field,
  FilterStrip,
  Icon,
  IconButton,
  Menu,
  Row,
  ScreenHeader,
  Section,
  Sheet,
  StatusDot,
  TaskPriorityIcon,
  TaskStatusIcon,
  Text,
} = await import("../components/kit");

afterEach(() => {
  resetNative();
});

describe("design tokens", () => {
  test("text scale, weights, radii, and gutter match the mobile spec", () => {
    expect(typeScale).toEqual({
      caption: { fontSize: 12, lineHeight: 17 },
      meta: { fontSize: 13, lineHeight: 19 },
      body: { fontSize: 15, lineHeight: 22 },
      row: { fontSize: 16, lineHeight: 24 },
      title: { fontSize: 18, lineHeight: 26 },
      empty: { fontSize: 22, lineHeight: 30 },
    });
    expect(Object.values(fontWeight)).toEqual(["400", "500", "600"]);
    expect(radius).toEqual({ sm: 10, md: 16, full: 9999 });
    expect(space.gutter).toBe(16);
    expect(motion.spinnerDelay).toBe(300);
    expect(darkColors.canvas).toBe("#090a0d");
    expect(lightColors.canvas).toBe("#fafafb");
    expect(darkColors.bubble).not.toBe(darkColors.accentSoft);
  });
});

describe("plainError", () => {
  test("strips raw JSON payloads into plain English and keeps details collapsed", () => {
    const raw = '{"error":{"type":"server_error","code":500,"detail":"/srv/helm/db.sqlite"}}';
    const res = plainError(raw);
    expect(res.message).not.toContain("{");
    expect(res.message).not.toContain("/srv/");
    expect(res.message.length).toBeLessThanOrEqual(140);
    expect(res.details).toContain("server_error");
  });

  test("handles arbitrary JSON without known error keys", () => {
    const raw = '{"status":503,"upstream":"gateway","trace":"abc-123"}';
    const res = plainError(raw, { subject: "Studio" });
    expect(res.message).not.toContain("{");
    expect(res.message).toContain("Studio");
    expect(res.details).toContain("upstream");
  });

  test("classifies AI provider failures cleanly", () => {
    const res = plainError("Error: ANTHROPIC_API_KEY missing credential env:ANTHROPIC_API_KEY");
    expect(res.message).not.toContain("env:");
    expect(res.details).toBeDefined();
  });

  test("a computer that does not know a call yet asks for its update, without technical words", () => {
    for (const method of ["threads.markUnread", "threads.rename"]) {
      const err = plainError(Object.assign(new Error(`unknown method ${method}`), { code: "not_found" }));
      expect(err).toEqual({ message: "This computer needs the newest Helm for that. Update it in Settings › Computers.", canRetry: false });
    }
  });

  test("keeps calm plain English untouched", () => {
    expect(plainErrorText("Could not find that task.")).toBe("Could not find that task.");
  });
});

describe("haptics", () => {
  test("does nothing on web and fires on native", () => {
    platform.OS = "web";
    hapticSend();
    hapticSelection();
    hapticSuccess();
    hapticWarning();
    expect(hapticCalls).toHaveLength(0);

    platform.OS = "android";
    hapticSend();
    hapticSelection();
    hapticSuccess();
    hapticWarning();
    expect(hapticCalls.map((c) => c.method)).toEqual(["impact", "selection", "notification", "notification"]);
  });
});

describe("kit components", () => {
  test("ErrorLine shows plain words, Retry, and toggles Details without exposing raw JSON upfront", async () => {
    let retries = 0;
    const raw = '{"error":{"code":"ECONNREFUSED","host":"10.0.0.2:4242"}}';
    const screen = await openScreen(
      <ErrorLine error={raw} onRetry={() => { retries += 1; }} />,
    );
    try {
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.text()).not.toContain("ECONNREFUSED");
      expect(screen.text()).not.toContain("{");
      expect(screen.text()).toContain("Try again");
      expect(screen.text()).toContain("Details");

      screen.labelled("Try again")[0]?.press?.();
      expect(retries).toBe(1);

      screen.labelled("Details")[0]?.press?.();
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.text()).toContain("ECONNREFUSED");
      expect(screen.text()).toContain("Hide details");
    } finally {
      await screen.close();
    }
  });

  test("Row, Button, IconButton, Field, Section, EmptyState, FilterStrip, Menu, and Sheet render and fire handlers", async () => {
    let rowPressed = 0;
    let btnPressed = 0;
    let iconPressed = 0;
    let selectedFilter = "a";
    let menuChoice = "";
    let menuClosed = 0;
    let fieldText = "hello";

    const screen = await openScreen(
      <>
        <ScreenHeader
          title="Board"
          right={<IconButton icon="plus" accessibilityLabel="New task" onPress={() => { iconPressed += 1; }} />}
        />
        <FilterStrip
          options={[{ value: "a", label: "Active", count: 3 }, { value: "b", label: "Backlog" }]}
          value={selectedFilter}
          onChange={(v) => { selectedFilter = v; }}
        />
        <Section title="Working">
          <Row
            title="Ship release"
            subtitle="Updated 2m ago"
            value="Studio"
            leading={<TaskStatusIcon status="working" />}
            trailing={<TaskPriorityIcon priority="high" />}
            chevron
            onPress={() => { rowPressed += 1; }}
          />
        </Section>
        <Field label="Title" value={fieldText} onChangeText={(v) => { fieldText = v; }} onClear={() => { fieldText = ""; }} />
        <Button label="Save" tone="primary" icon="check" onPress={() => { btnPressed += 1; }} />
        <EmptyState title="Nothing here" body="Start a conversation." icon="chats" />
        <StatusDot tone="ok" />
        <Icon name="settings" />
        <Text variant="caption" tone="subtle">Meta</Text>
        <Sheet open title="Quick sheet" onClose={() => undefined}>
          <Text>Sheet content</Text>
        </Sheet>
        <Menu
          open
          title="Actions"
          onClose={() => { menuClosed += 1; }}
          items={[{ key: "archive", label: "Archive", icon: "archive", onPress: () => { menuChoice = "archive"; } }]}
        />
      </>,
    );
    try {
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.text()).toContain("Board");
      expect(screen.text()).toContain("Active 3");
      expect(screen.text()).toContain("Ship release");
      expect(screen.text()).toContain("Quick sheet");
      expect(screen.text()).toContain("Sheet content");
      expect(screen.text()).toContain("Nothing here");

      screen.labelled("Ship release, Studio")[0]?.press?.();
      screen.labelled("Save")[0]?.press?.();
      screen.labelled("New task")[0]?.press?.();
      screen.labelled("Backlog")[0]?.press?.();
      screen.labelled("Archive")[0]?.press?.();
      screen.labelled("Clear")[0]?.press?.();

      expect(rowPressed).toBe(1);
      expect(btnPressed).toBe(1);
      expect(iconPressed).toBe(1);
      expect(selectedFilter).toBe("b");
      expect(menuChoice).toBe("archive");
      expect(menuClosed).toBe(1);
      expect(fieldText).toBe("");
    } finally {
      await screen.close();
    }
  });

  test("DelayedSpinner stays hidden before 300ms and appears after", async () => {
    const screen = await openScreen(<DelayedSpinner label="Loading" delayMs={40} />);
    try {
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.text()).not.toContain("Loading");
      await new Promise((r) => setTimeout(r, 50));
      expect(screen.text()).toContain("Loading");
    } finally {
      await screen.close();
    }
  });

  test("Sheet renders on web without native gestures", async () => {
    platform.OS = "web";
    const screen = await openScreen(
      <Sheet open title="Web sheet" onClose={() => undefined}>
        <Text>Hello web</Text>
      </Sheet>,
    );
    try {
      await new Promise((r) => setTimeout(r, 10));
      expect(screen.text()).toContain("Web sheet");
      expect(screen.text()).toContain("Hello web");
    } finally {
      await screen.close();
    }
  });
});
