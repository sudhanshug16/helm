import { afterEach, expect, test } from "bun:test";
import { newId, nowIso, type RpcInput, type RpcOutput, type Task, type TaskStatus } from "@helm/protocol";
import { useHelmStore, type HelmState } from "../../store/useHelmStore";

type ListInput = Partial<RpcInput<"tasks.list">>;
type ListOutput = RpcOutput<"tasks.list">;

const realCall = useHelmStore.getState().call;
afterEach(() => { useHelmStore.setState({ call: realCall, counts: {} }); });

const mix: Partial<Record<TaskStatus, number>> = { backlog: 20, working: 15, blocked: 5, in_review: 10, shipped: 620, archived: 70 };
const projectIds = [undefined, newId("project"), newId("project")];
const tasks: Task[] = Object.entries(mix).flatMap(([status, size]) => Array.from({ length: size }, (_, index) => ({
  id: newId("task"), key: `T-${index + 1}`, title: `Synthetic ${status} ${index}`, description: "", status: status as TaskStatus,
  domain: index % 2 ? "ops" : "engineering", priority: "normal", assigneeRoleIds: [], labels: [], createdBy: "owner",
  createdAt: nowIso(), updatedAt: nowIso(), ...(projectIds[index % 3] && { projectId: projectIds[index % 3] }),
} satisfies Task)));
const tally = Object.fromEntries(Object.entries(mix)) as ListOutput["counts"];

/** `tasks.list` with the pod's status filter, default active statuses and offset paging. */
function listTasks({ status, limit = 50, cursor }: ListInput): ListOutput {
  const matching = tasks.filter((task) => status?.length ? status.includes(task.status) : !["shipped", "archived"].includes(task.status));
  const offset = Number(cursor ?? 0);
  const end = offset + limit;
  return { items: matching.slice(offset, end), ...(end < matching.length && { nextCursor: String(end) }) };
}

function stubPod(respond: (params: ListInput) => ListOutput | Promise<ListOutput>) {
  const requests: ListInput[] = [];
  const call = async (method: string, params: ListInput) => {
    expect(method).toBe("tasks.list");
    requests.push(params);
    return respond(params);
  };
  useHelmStore.setState({ call: call as unknown as HelmState["call"], counts: {} });
  return requests;
}

/** Count a status by paging through every task, as the store did before it read `counts`. */
function pagedCount(status: TaskStatus) {
  let total = 0;
  let cursor: string | undefined;
  do {
    const page = listTasks({ status: [status], limit: 500, cursor });
    total += page.items.length;
    cursor = page.nextCursor;
  } while (cursor);
  return total;
}

test("finished-task counts come from one small request and match paging through every task", async () => {
  const requests = stubPod((params) => ({ ...listTasks(params), counts: tally }));
  await useHelmStore.getState().getCounts();
  expect(useHelmStore.getState().counts).toEqual({ shipped: pagedCount("shipped"), archived: pagedCount("archived") });
  expect(useHelmStore.getState().counts).toEqual({ shipped: 620, archived: 70 });
  expect(requests).toEqual([{ limit: 1 }]);
});

test("a status missing from counts means zero, without paging", async () => {
  const requests = stubPod(() => ({ items: [], counts: { archived: 3 } as ListOutput["counts"] }));
  await useHelmStore.getState().getCounts();
  expect(useHelmStore.getState().counts).toEqual({ shipped: 0, archived: 3 });
  expect(requests).toHaveLength(1);
});

test("a pod that sends no counts is still counted page by page", async () => {
  const requests = stubPod(listTasks);
  await useHelmStore.getState().getCounts();
  expect(useHelmStore.getState().counts).toEqual({ shipped: 620, archived: 70 });
  expect(requests.filter(({ status }) => status?.[0] === "shipped").map(({ cursor }) => cursor)).toEqual([undefined, "500"]);
  expect(requests.filter(({ status }) => status?.[0] === "archived")).toHaveLength(1);
});

test("a stale counts response is ignored after a newer refresh or a new session", async () => {
  const pending: ((counts: Partial<Record<TaskStatus, number>>) => void)[] = [];
  stubPod(() => new Promise((resolve) => {
    pending.push((counts) => resolve({ items: [], counts: counts as ListOutput["counts"] }));
  }));
  const older = useHelmStore.getState().getCounts();
  const newer = useHelmStore.getState().getCounts();
  pending[1]!({ shipped: 8, archived: 2 });
  await newer;
  pending[0]!({ shipped: 7, archived: 1 });
  await older;
  expect(useHelmStore.getState().counts).toEqual({ shipped: 8, archived: 2 });

  const previousSession = useHelmStore.getState().getCounts();
  useHelmStore.setState((state) => ({ session: state.session + 1, counts: {} }));
  pending[2]!({ shipped: 99, archived: 99 });
  await previousSession;
  expect(useHelmStore.getState().counts).toEqual({});
});
