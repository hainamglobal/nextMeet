import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const { mockFrappeRequest, mockToastError, mockToastSuccess, mockSession } =
	vi.hoisted(() => ({
		mockFrappeRequest: vi.fn(),
		mockToastError: vi.fn(),
		mockToastSuccess: vi.fn(),
		mockSession: { isLoggedIn: false },
	}));

vi.mock("frappe-ui", () => ({
	frappeRequest: mockFrappeRequest,
	toast: {
		error: mockToastError,
		success: mockToastSuccess,
	},
}));

vi.mock("../../data/session", () => ({
	session: mockSession,
}));

import { useMeetingHandlers } from "../useMeetingHandlers";

function createTestDeps(
	overrides: {
		guestId?: string | null;
		user?: { user_id?: string; is_guest?: boolean } | null;
	} = {},
) {
	const lobbyStore = {
		isWaitingForApproval: true,
		isJoinRequestRejected: false,
		lobbyUsers: [],
		lobbyParticipantCount: 0,
		isInLobby: false,
		waitingUsers: [],
		loadingUsers: [],
		setLobbyUsers: vi.fn(),
		addLobbyUser: vi.fn(),
		removeLobbyUser: vi.fn(),
		$reset: vi.fn(),
	};

	const connectionState = {
		isConnecting: false,
		connectionError: null,
		isInPreview: false,
		isSetupComplete: false,
		isNetworkDisconnected: false,
		codecStrategy: "svc",
		networkQuality: "good",
		connectionIssues: [],
		guestId: overrides.guestId ?? null,
		guestAuthToken: null,
		guestSfuUrl: null,
		guestSfuPort: null,
		guestSessionToken: null,
		justCreated: false,
		isHost: false,
		$reset: vi.fn(),
	};

	const router = {
		push: vi.fn(),
	};

	const currentUserRef = ref(overrides.user ?? null);
	const resetCurrentUser = vi.fn(() => {
		currentUserRef.value = {};
	});
	const joinMeetingRoom = vi.fn().mockResolvedValue(undefined);

	const deps = {
		connectionState,
		mediaState: {} as never,
		participantStore: {} as never,
		chatStore: {} as never,
		lobbyStore,
		reactionStore: {} as never,
		raiseHandStore: {} as never,
		gridLayout: {} as never,
		currentUser: {
			currentUser: currentUserRef,
			setCurrentUser: vi.fn(),
			resetCurrentUser,
		} as never,
		sfuConnection: {
			sfuManager: ref(null),
			sfuClient: {} as never,
			joinMeetingRoom,
			handleGuestJoinResult: vi.fn(),
		},
		mediaControls: {
			initializeCamera: vi.fn(),
			applySpeakerDevice: vi.fn(),
			switchInputDevice: vi.fn(),
		},
		lobby: {
			approveUser: vi.fn(),
			approveAllUsers: vi.fn(),
			rejectUser: vi.fn(),
		},
		meetingDoc: {
			doc: null,
			setValue: { submit: vi.fn() },
			reload: vi.fn(),
		},
		meetingId: "abcd-efgh-ijkl",
		isCurrentUserHost: ref(false),
		isPeopleOpen: ref(false),
		notifiedLobbyUsers: ref(new Set<string>()),
		router: router as never,
	};

	return {
		deps,
		lobbyStore,
		connectionState,
		router,
		resetCurrentUser,
		joinMeetingRoom,
	};
}

describe("useMeetingHandlers waiting room leave", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mockSession.isLoggedIn = false;
		mockFrappeRequest.mockResolvedValue({ removed: true });
		vi.stubGlobal("sessionStorage", {
			getItem: vi.fn().mockReturnValue(null),
			setItem: vi.fn(),
			removeItem: vi.fn(),
		});
	});

	it("cancels join request and navigates home when leaving waiting room as guest", async () => {
		const { deps, lobbyStore, router } = createTestDeps({
			guestId: "guest_123",
		});
		const { leaveWaitingRoom } = useMeetingHandlers(deps);

		await leaveWaitingRoom();

		expect(mockFrappeRequest).toHaveBeenCalledWith({
			url: "meet.api.meeting.cancel_join_request",
			params: {
				meeting_id: "abcd-efgh-ijkl",
				guest_id: "guest_123",
			},
		});
		expect(lobbyStore.isWaitingForApproval).toBe(false);
		expect(lobbyStore.isJoinRequestRejected).toBe(false);
		expect(lobbyStore.isInLobby).toBe(false);
		expect(router.push).toHaveBeenCalledWith({ name: "Home" });
	});

	it("still resets waiting state and navigates home if cancel request fails", async () => {
		mockFrappeRequest.mockRejectedValueOnce(new Error("network error"));
		const { deps, lobbyStore, router } = createTestDeps();
		const { leaveWaitingRoom } = useMeetingHandlers(deps);

		await leaveWaitingRoom();

		expect(lobbyStore.isWaitingForApproval).toBe(false);
		expect(lobbyStore.isJoinRequestRejected).toBe(false);
		expect(lobbyStore.isInLobby).toBe(false);
		expect(router.push).toHaveBeenCalledWith({ name: "Home" });
	});

	it("cancels pending approval and navigates home when leaving lobby", async () => {
		const { deps, lobbyStore, router } = createTestDeps({
			guestId: "guest_456",
		});
		lobbyStore.isInLobby = true;
		lobbyStore.lobbyParticipantCount = 2;
		const { leaveLobby } = useMeetingHandlers(deps);

		await leaveLobby();

		expect(mockFrappeRequest).toHaveBeenCalledWith({
			url: "meet.api.meeting.cancel_join_request",
			params: {
				meeting_id: "abcd-efgh-ijkl",
				guest_id: "guest_456",
			},
		});
		expect(lobbyStore.isInLobby).toBe(false);
		expect(lobbyStore.isWaitingForApproval).toBe(false);
		expect(lobbyStore.lobbyParticipantCount).toBe(0);
		expect(router.push).toHaveBeenCalledWith({ name: "Home" });
	});
});

describe("useMeetingHandlers tryJoinAgain", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		mockSession.isLoggedIn = false;
		vi.stubGlobal("sessionStorage", {
			getItem: vi.fn().mockReturnValue(null),
			setItem: vi.fn(),
			removeItem: vi.fn(),
		});
	});

	it("returns rejected guest to preview without calling joinMeetingRoom", async () => {
		const {
			deps,
			lobbyStore,
			connectionState,
			resetCurrentUser,
			joinMeetingRoom,
		} = createTestDeps({
			guestId: "guest_789",
			user: { user_id: "guest_789", is_guest: true },
		});
		lobbyStore.isJoinRequestRejected = true;
		connectionState.isInPreview = false;

		const { tryJoinAgain } = useMeetingHandlers(deps);
		await tryJoinAgain();
		await vi.advanceTimersByTimeAsync(500);

		expect(lobbyStore.isJoinRequestRejected).toBe(false);
		expect(connectionState.isInPreview).toBe(true);
		expect(connectionState.guestId).toBeNull();
		expect(resetCurrentUser).toHaveBeenCalledTimes(1);
		expect(joinMeetingRoom).not.toHaveBeenCalled();
	});

	it("returns guest-flow user even when session is logged in to preview without calling joinMeetingRoom", async () => {
		mockSession.isLoggedIn = true;
		const {
			deps,
			lobbyStore,
			connectionState,
			resetCurrentUser,
			joinMeetingRoom,
		} = createTestDeps({
			guestId: "guest_999",
			user: { user_id: "guest_999", is_guest: true },
		});
		lobbyStore.isJoinRequestRejected = true;
		connectionState.isInPreview = false;

		const { tryJoinAgain } = useMeetingHandlers(deps);
		await tryJoinAgain();
		await vi.advanceTimersByTimeAsync(500);

		expect(lobbyStore.isJoinRequestRejected).toBe(false);
		expect(connectionState.isInPreview).toBe(true);
		expect(resetCurrentUser).toHaveBeenCalledTimes(1);
		expect(joinMeetingRoom).not.toHaveBeenCalled();
	});

	it("retries joinMeetingRoom for logged-in non-guest users", async () => {
		mockSession.isLoggedIn = true;
		const { deps, lobbyStore, connectionState, joinMeetingRoom } =
			createTestDeps({
				user: { user_id: "user@example.com", is_guest: false },
			});
		lobbyStore.isJoinRequestRejected = true;
		connectionState.isInPreview = false;

		const { tryJoinAgain } = useMeetingHandlers(deps);
		await tryJoinAgain();
		await vi.advanceTimersByTimeAsync(300);

		expect(lobbyStore.isJoinRequestRejected).toBe(false);
		expect(connectionState.isInPreview).toBe(true);
		expect(joinMeetingRoom).toHaveBeenCalledTimes(1);
	});
});
