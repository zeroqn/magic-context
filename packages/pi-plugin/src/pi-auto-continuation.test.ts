import { afterEach, expect, test } from "bun:test";
import {
	__test,
	clearPiContextReceipt,
	registerPiGuardedContext,
} from "./pi-context-refusal";
import { __setPiHarnessKindForTesting } from "./pi-harness-kind";
import { PiStorageBusyError } from "./pi-raw-fallback";

const SESSION = "auto-continuation";

function harness() {
	__setPiHarnessKindForTesting("pi");
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const refusals: string[] = [];
	const sent: Array<{
		message: Record<string, unknown>;
		options: Record<string, unknown>;
	}> = [];
	let idle = true;
	let aborts = 0;
	let refusal: unknown = new PiStorageBusyError();
	const ctx = {
		sessionManager: { getSessionId: () => SESSION, getBranch: () => [] },
		ui: { notify: () => {} },
		abort: () => {
			aborts++;
		},
		isIdle: () => idle,
	};
	registerPiGuardedContext(
		{
			on: (
				name: string,
				handler: (event: unknown, ctx: unknown) => unknown,
			) => {
				handlers.set(name, handler);
			},
			appendEntry: (_type: string, data: { message: string }) =>
				refusals.push(data.message),
			sendMessage: (
				message: Record<string, unknown>,
				options: Record<string, unknown>,
			) => sent.push({ message, options }),
		} as never,
		async () => {
			throw refusal;
		},
	);
	const emit = (name: string, event: unknown) => {
		const handler = handlers.get(name);
		if (!handler) throw new Error(`missing ${name}`);
		return handler(event, ctx);
	};
	return {
		refusals,
		sent,
		setIdle(value: boolean) {
			idle = value;
		},
		setRefusal(value: unknown) {
			refusal = value;
		},
		context: () => emit("context", { messages: [] }),
		settled: (aborted = true) => emit("agent_settled", { aborted }),
		userPrompt: () =>
			emit("before_agent_start", { messageType: "user", prompt: "hi" }),
		shutdown: () => emit("session_shutdown", {}),
		get aborts() {
			return aborts;
		},
	};
}

const settle = (ms = 30) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));
let restoreDelays: (() => void) | undefined;

afterEach(() => {
	restoreDelays?.();
	restoreDelays = undefined;
	clearPiContextReceipt(SESSION);
	__setPiHarnessKindForTesting(undefined);
});

test("a busy-store refusal continues the turn automatically once the run settles", async () => {
	restoreDelays = __test.setPiAutoRetryDelays([5]);
	const h = harness();
	await h.context();
	expect(h.refusals).toHaveLength(1);
	expect(h.aborts).toBe(1);
	// Nothing starts while the refused run is still settling.
	expect(h.sent).toEqual([]);
	h.settled(true);
	await settle();
	expect(h.sent).toEqual([
		{
			message: {
				customType: "magic-context-auto-retry",
				content:
					"<system-reminder>\nMagic Context did not send the previous request because context preparation failed. Continue the task from where you left off; do not repeat work that already completed.\n</system-reminder>",
				display: false,
			},
			options: { triggerTurn: true },
		},
	]);
});

test("automatic continuation is bounded and a user prompt starts the count again", async () => {
	restoreDelays = __test.setPiAutoRetryDelays([5, 5]);
	const h = harness();
	// Each refusal consumes one delay from the schedule.
	for (let attempt = 1; attempt <= 2; attempt++) {
		await h.context();
		h.settled(true);
		await settle();
		expect(h.sent).toHaveLength(attempt);
	}
	// The schedule is spent: the refusal stands until the user acts.
	await h.context();
	h.settled(true);
	await settle();
	expect(h.sent).toHaveLength(2);
	// A real user prompt is progress: the next refusal gets a continuation again.
	h.userPrompt();
	await h.context();
	h.settled(true);
	await settle();
	expect(h.sent).toHaveLength(3);
});

test("a pending continuation is dropped when the session is not idle or shuts down", async () => {
	restoreDelays = __test.setPiAutoRetryDelays([5]);
	const h = harness();
	await h.context();
	h.settled(true);
	h.setIdle(false);
	await settle();
	expect(h.sent).toEqual([]);
	h.setIdle(true);
	h.shutdown();
	setTimeout(() => {}, 0);
});
