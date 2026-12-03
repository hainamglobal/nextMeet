import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearGuestSession,
	getReusableGuestId,
	saveGuestSession,
} from "../guestSession";

function createMemoryStorage() {
	const store = new Map<string, string>();
	return {
		getItem: (key: string) => store.get(key) ?? null,
		setItem: (key: string, val: string) => {
			store.set(key, val);
		},
		removeItem: (key: string) => {
			store.delete(key);
		},
	};
}

describe("guestSession", () => {
	beforeEach(() => {
		vi.stubGlobal("sessionStorage", createMemoryStorage());
		vi.stubGlobal("localStorage", createMemoryStorage());
	});

	it("reuses guest_id from sessionStorage on refresh for the same meeting", () => {
		saveGuestSession("aaaa-bbbb-cccc", "guest_1", "Alice", "joined");
		expect(getReusableGuestId("aaaa-bbbb-cccc")).toBe("guest_1");
		expect(getReusableGuestId("xxxx-yyyy-zzzz")).toBeUndefined();
	});

	it("falls back to localStorage when tab was closed and reopened", () => {
		saveGuestSession("aaaa-bbbb-cccc", "guest_1", "Alice", "joined");
		vi.stubGlobal("sessionStorage", createMemoryStorage());

		expect(getReusableGuestId("aaaa-bbbb-cccc")).toBe("guest_1");
	});

	it("clears both sessionStorage and localStorage on explicit leave", () => {
		saveGuestSession("aaaa-bbbb-cccc", "guest_1", "Alice", "joined");
		clearGuestSession("aaaa-bbbb-cccc");

		expect(getReusableGuestId("aaaa-bbbb-cccc")).toBeUndefined();
	});
});
