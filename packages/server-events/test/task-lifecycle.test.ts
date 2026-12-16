import { expect, it } from "vitest";
import { TaskCenter } from "../src/tasks.js";
import { FakeChannel } from "./helpers.js";

// MCP Tasks: completed, failed and cancelled are terminal, including late worker callbacks.
it.each(["completed", "failed", "cancelled"])("preserves %s without emitting a second terminal state", status => {
	const tasks = new TaskCenter();
	const channel = new FakeChannel(1);
	const { taskId } = tasks.create();
	tasks.attach(channel, [taskId]);
	const terminal = status === "completed" ? tasks.complete(taskId, { ok: true })
		: status === "failed" ? tasks.fail(taskId, { code: -32603 }) : tasks.cancel({ taskId });

	expect(tasks.fail(taskId, { message: "late" })).toEqual(terminal);
	expect(tasks.complete(taskId, {})).toEqual(terminal);
	expect(tasks.requestInput(taskId, {})).toEqual(terminal);
	expect(tasks.get({ taskId })).toEqual(terminal);
	expect(channel.methods()).toEqual(["notifications/tasks"]);
});
