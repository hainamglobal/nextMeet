import { beforeEach, describe, expect, it, vi } from "vitest";
import { SFUConnectionManager } from "../SFUConnectionManager";

type ReconnectHarness = {
	handleSocketReconnect: () => Promise<void>;
	lastJoinUserData: unknown;
	lastJoinMediaState: unknown;
	disconnectedAt: number | null;
};

function createManager() {
	const sfuClient = {
		joinRoom: vi.fn().mockResolvedValue({ success: true }),
		getRoomParticipants: vi.fn().mockResolvedValue([{ user_id: "user-1" }]),
		socket: { on: vi.fn() },
		on: vi.fn(),
		isConnected: vi.fn().mockReturnValue(true),
		leaveRoom: vi.fn(),
		disconnect: vi.fn(),
	};
	const recoveryManager = {
		reset: vi.fn(),
		setupTransportEventHandlers: vi.fn(),
		recoverTransportIce: vi.fn(),
	};
	const mediaManager = {
		cleanup: vi.fn(),
		consumerManager: {
			cleanupParticipantConsumers: vi.fn().mockReturnValue([]),
			getConsumersByParticipant: vi.fn().mockReturnValue([]),
			removeConsumer: vi.fn(),
			getScreenShareConsumers: vi.fn().mockReturnValue([]),
		},
		processedConsumers: new Set<string>(),
		isScreenShareActive: false,
		subscribeToRemoteProducer: vi.fn(),
	};
	const transportManager = {
		initializeDevice: vi.fn().mockResolvedValue(undefined),
		createReceiveTransport: vi.fn().mockResolvedValue(undefined),
		cleanup: vi.fn(),
		isDeviceLoaded: vi.fn().mockReturnValue(true),
	};
	const manager = new SFUConnectionManager({
		sfuClient: sfuClient as never,
		videoManager: { cleanup: vi.fn() } as never,
		participantManager: {
			syncParticipants: vi.fn(),
			hasParticipant: vi.fn(),
			addParticipant: vi.fn(),
			removeParticipant: vi.fn(),
			updateMediaState: vi.fn(),
			updateParticipant: vi.fn(),
		} as never,
		transportManager: transportManager as never,
		mediaManager: mediaManager as never,
		recoveryManager: recoveryManager as never,
	});
	const onSessionExpired = vi.fn();
	manager.initialize("meeting-1", { user_id: "user-1" }, { onSessionExpired });
	const internal = manager as unknown as ReconnectHarness;
	internal.lastJoinUserData = { name: "Alice" };
	internal.lastJoinMediaState = { audio_enabled: true };
	return { manager, internal, sfuClient, onSessionExpired };
}

describe("SFUConnectionManager handleSocketReconnect", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	});

	it("leaves the meeting when the server rejects reconnect as RECONNECT_EXPIRED", async () => {
		const { internal, sfuClient, onSessionExpired } = createManager();
		sfuClient.joinRoom.mockRejectedValue(
			Object.assign(new Error("Phiên kết nối cuộc họp đã hết hạn"), {
				code: "RECONNECT_EXPIRED",
			}),
		);

		await internal.handleSocketReconnect();

		expect(sfuClient.joinRoom).toHaveBeenCalledWith(
			"meeting-1",
			{ name: "Alice" },
			{ audio_enabled: true },
			{ isReconnect: true },
		);
		expect(onSessionExpired).toHaveBeenCalledTimes(1);
		expect(sfuClient.getRoomParticipants).not.toHaveBeenCalled();
	});

	it("leaves the meeting when reconnect fails after the 30s grace period", async () => {
		const { internal, sfuClient, onSessionExpired } = createManager();
		internal.disconnectedAt = Date.now() - 31_000;
		sfuClient.joinRoom.mockRejectedValue(new Error("Not connected to SFU"));

		await internal.handleSocketReconnect();

		expect(onSessionExpired).toHaveBeenCalledTimes(1);
	});

	it("leaves the meeting when reconnect restores the socket but the peer is gone", async () => {
		const { internal, sfuClient, onSessionExpired } = createManager();
		sfuClient.getRoomParticipants.mockResolvedValue([
			{ user_id: "someone-else" },
		]);

		await internal.handleSocketReconnect();

		expect(onSessionExpired).toHaveBeenCalledTimes(1);
	});

	it("restores the session when reconnect join succeeds within 30s", async () => {
		const { internal, sfuClient, onSessionExpired } = createManager();
		internal.disconnectedAt = Date.now() - 5_000;

		await internal.handleSocketReconnect();

		expect(onSessionExpired).not.toHaveBeenCalled();
		expect(sfuClient.joinRoom).toHaveBeenCalledWith(
			"meeting-1",
			{ name: "Alice" },
			{ audio_enabled: true },
			{ isReconnect: true },
		);
		expect(sfuClient.getRoomParticipants).toHaveBeenCalledTimes(1);
	});
});
