import { beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";

const { mockFrappeRequest, mockToastError, mockToastSuccess } = vi.hoisted(
	() => ({
		mockFrappeRequest: vi.fn(),
		mockToastError: vi.fn(),
		mockToastSuccess: vi.fn(),
	}),
);

vi.mock("frappe-ui", () => ({
	frappeRequest: mockFrappeRequest,
	toast: {
		error: mockToastError,
		success: mockToastSuccess,
	},
}));

import { useMeetingHandlers } from "../useMeetingHandlers";

function createTestDeps(overrides: { guestId?: string | null } = {}) {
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
			currentUser: ref(null),
			setCurrentUser: vi.fn(),
		} as never,
		sfuConnection: {
			sfuManager: ref(null),
			sfuClient: {} as never,
			joinMeetingRoom: vi.fn(),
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

	return { deps, lobbyStore, router };
}

describe("useMeetingHandlers waiting room leave", () => {
	beforeEach(() => {
		vi.clearAllMocks();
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
