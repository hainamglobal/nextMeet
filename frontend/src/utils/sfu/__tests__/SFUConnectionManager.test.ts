import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SFUConnectionManager } from "../SFUConnectionManager";

type ReconnectHarness = {
	handleSocketReconnect: () => Promise<void>;
	markNetworkDisconnected: (reason?: string, fromSocket?: boolean) => void;
	lastJoinUserData: unknown;
	lastJoinMediaState: unknown;
	disconnectedAt: number | null;
	lastSocketActivityAt: number | null;
};

function createManager() {
	const engineClose = vi.fn();
	const sfuClient = {
		joinRoom: vi.fn().mockResolvedValue({ success: true }),
		getRoomParticipants: vi.fn().mockResolvedValue([{ user_id: "user-1" }]),
		socket: {
			on: vi.fn(),
			off: vi.fn(),
			active: true,
			io: { engine: { close: engineClose } },
		},
		on: vi.fn(),
		off: vi.fn(),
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
	return { manager, internal, sfuClient, recoveryManager, onSessionExpired, engineClose };
}

describe("SFUConnectionManager handleSocketReconnect", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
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

	it("expires session after 30s when browser goes offline even without socket disconnect", async () => {
		const { manager, onSessionExpired } = createManager();
		manager.isConnected = true;

		manager.handleBrowserOffline();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(onSessionExpired).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(onSessionExpired).toHaveBeenCalledTimes(1);
	});

	it("expires session immediately on network recovery when offline exceeded 30s", async () => {
		const { manager, internal, sfuClient, onSessionExpired } = createManager();
		manager.isConnected = true;
		internal.disconnectedAt = Date.now() - 31_000;

		await manager.verifySessionAfterNetworkRecovery();

		expect(onSessionExpired).toHaveBeenCalledTimes(1);
		expect(sfuClient.getRoomParticipants).not.toHaveBeenCalled();
	});

	it("expires session on network recovery when server already removed the user", async () => {
		const { manager, sfuClient, onSessionExpired } = createManager();
		manager.isConnected = true;
		sfuClient.getRoomParticipants.mockResolvedValue([
			{ user_id: "someone-else" },
		]);

		await manager.verifySessionAfterNetworkRecovery();

		expect(onSessionExpired).toHaveBeenCalledTimes(1);
	});

	it("recovers transport ICE and syncs participants when still in room on network recovery", async () => {
		const { manager, internal, sfuClient, recoveryManager, onSessionExpired } =
			createManager();
		manager.isConnected = true;
		internal.disconnectedAt = Date.now() - 5_000;

		await manager.verifySessionAfterNetworkRecovery();

		expect(onSessionExpired).not.toHaveBeenCalled();
		expect(sfuClient.getRoomParticipants).toHaveBeenCalledWith(5_000);
		expect(recoveryManager.recoverTransportIce).toHaveBeenCalledWith(
			"network_online",
		);
		expect(internal.disconnectedAt).toBeNull();
	});

	it("closes half-open transport to trigger reconnect when online probe fails within grace period", async () => {
		const { manager, internal, sfuClient, onSessionExpired, engineClose } =
			createManager();
		manager.isConnected = true;
		internal.disconnectedAt = Date.now() - 5_000;
		sfuClient.getRoomParticipants.mockRejectedValue(
			new Error("Request timeout: get_room_participants"),
		);

		await manager.verifySessionAfterNetworkRecovery();

		expect(onSessionExpired).not.toHaveBeenCalled();
		expect(engineClose).toHaveBeenCalledTimes(1);
	});

	it("expires session immediately when disconnected by server", () => {
		const { manager, internal, onSessionExpired } = createManager();
		manager.isConnected = true;

		internal.markNetworkDisconnected("io server disconnect");

		expect(onSessionExpired).toHaveBeenCalledTimes(1);
	});

	it("subtracts prior heartbeat silence when socket disconnects after ping timeout", async () => {
		const { manager, internal, onSessionExpired } = createManager();
		manager.isConnected = true;
		internal.lastSocketActivityAt = Date.now() - 11_000;

		internal.markNetworkDisconnected("ping timeout");
		await vi.advanceTimersByTimeAsync(21_999);
		expect(onSessionExpired).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(onSessionExpired).toHaveBeenCalledTimes(1);
	});
});
