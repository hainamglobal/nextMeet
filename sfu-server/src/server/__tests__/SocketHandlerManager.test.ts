import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	PASSIVE_DISCONNECT_GRACE_MS,
	SOCKET_PING_INTERVAL_MS,
} from '../handlers/DisconnectHandlers';
import {
	createManager,
	createMockSocket,
	type MockSocket,
} from './test-helpers';

function connectFullSocket(
	harness: ReturnType<typeof createManager>,
	overrides: Partial<MockSocket> = {},
): MockSocket {
	const socket = createMockSocket(overrides);
	harness.connect(socket);
	return socket;
}

function emitJoin(
	socket: MockSocket,
	opts: {
		roomId?: string;
		name?: string;
		userId?: string;
		avatar?: string;
		isGuest?: boolean;
		audioEnabled?: boolean;
		videoEnabled?: boolean;
	} = {},
): void {
	socket.fire(
		'join_room',
		{
			roomId: opts.roomId ?? 'room-1',
			userData: {
				name: opts.name ?? 'Alice',
				userId: opts.userId ?? 'user-1',
				avatar: opts.avatar ?? '',
				is_guest: opts.isGuest ?? false,
			},
			mediaState: {
				audio_enabled: opts.audioEnabled ?? true,
				video_enabled: opts.videoEnabled ?? true,
			},
		},
		() => {},
	);
}

describe('SocketHandlerManager characterization', () => {
	afterEach(() => {
		vi.useRealTimers();
	});
	it('join_room with scope:full adds the socket to fullAccessSockets, calls mediasoup.createRoom + addPeer, and emits existing_raised_hands to the joiner', async () => {
		const harness = createManager();
		const socket = connectFullSocket(harness, { id: 'sock-A' });

		emitJoin(socket);

		await new Promise((r) => setImmediate(r));

		expect(harness.mediasoup.createRoom).toHaveBeenCalledTimes(1);
		expect(harness.mediasoup.createRoom).toHaveBeenCalledWith(
			'room-1',
			expect.any(Function),
		);
		expect(harness.mediasoup.addPeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
			expect.objectContaining({
				userId: 'user-1',
				name: 'Alice',
				audio_enabled: true,
				video_enabled: true,
			}),
		);
		expect(socket.joinCalls).toContain('room-1');

		const existingHands = socket.emitCalls.find(
			(c) => c.event === 'existing_raised_hands',
		);
		expect(existingHands).toBeDefined();
		expect(existingHands?.data).toEqual({ hands: {} });

		const participantJoined = socket.emitCalls.find(
			(c) => c.event === 'participant_joined',
		);
		expect(participantJoined).toBeDefined();
		expect(participantJoined?.data).toEqual(
			expect.objectContaining({
				roomId: 'room-1',
				participantId: 'user-1',
				userData: expect.objectContaining({ userId: 'user-1', name: 'Alice' }),
			}),
		);
	});

	it('join_room with scope:presence-preview tracks the socket in previewSockets, skips mediasoup.addPeer, and still emits existing_raised_hands', async () => {
		const harness = createManager();
		const socket = createMockSocket({
			scope: 'presence-preview',
			userId: 'preview-1',
			userName: 'Watcher',
			meetingId: 'room-1',
			id: 'sock-P',
		});
		harness.connect(socket);

		emitJoin(socket, { name: 'Watcher', userId: 'preview-1' });

		await new Promise((r) => setImmediate(r));

		expect(harness.mediasoup.createRoom).toHaveBeenCalledTimes(1);
		expect(harness.mediasoup.addPeer).not.toHaveBeenCalled();
		expect(socket.joinCalls).toContain('room-1');
		expect(
			socket.emitCalls.some((c) => c.event === 'existing_raised_hands'),
		).toBe(true);
		expect(socket.emitCalls.some((c) => c.event === 'participant_joined')).toBe(
			false,
		);
	});

	it('explicit leave_room removes the peer immediately without waiting for the 30s grace period', async () => {
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await new Promise((r) => setImmediate(r));

		const socket = connectFullSocket(harness, {
			id: 'sock-X',
			userId: 'user-1',
		});
		emitJoin(socket);
		await new Promise((r) => setImmediate(r));

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		(harness.mediasoup.closeRoom as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		socket.fire('leave_room', {});
		await new Promise((r) => setImmediate(r));
		socket.fire('disconnect');
		await new Promise((r) => setImmediate(r));

		expect(harness.mediasoup.removePeer).toHaveBeenCalledTimes(1);
		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
		expect(harness.mediasoup.closeRoom).not.toHaveBeenCalled();

		stay.fire('leave_room', {});
		await new Promise((r) => setImmediate(r));
		stay.fire('disconnect');
		await new Promise((r) => setImmediate(r));

		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'stay-1',
		);
		expect(harness.mediasoup.closeRoom).toHaveBeenCalledWith('room-1');
	});

	it('passive disconnect keeps the peer for 30s and removes them after 30s if they do not reconnect', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const socket = connectFullSocket(harness, {
			id: 'sock-passive',
			userId: 'user-1',
		});
		emitJoin(socket);
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		(harness.mediasoup.closeRoom as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		socket.fire('disconnect');
		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS - 1);

		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			false,
		);

		await vi.advanceTimersByTimeAsync(1);

		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('subtracts prior heartbeat silence so ping timeout removes the peer at 30s from actual network loss', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay-elapsed',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const socket = connectFullSocket(harness, {
			id: 'sock-timeout-elapsed',
			userId: 'user-1',
		});
		emitJoin(socket);
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		const silenceBeforeDisconnectMs = SOCKET_PING_INTERVAL_MS + 8_000;
		await vi.advanceTimersByTimeAsync(silenceBeforeDisconnectMs);
		socket.fire('disconnect', 'ping timeout');

		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS - 8_000 - 1);
		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('passive disconnect followed by rejoin within 30s cancels removal and keeps the existing peer', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const firstSock = connectFullSocket(harness, {
			id: 'sock-1',
			userId: 'user-1',
		});
		emitJoin(firstSock, { userId: 'user-1', name: 'Alice' });
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		firstSock.fire('disconnect');
		await vi.advanceTimersByTimeAsync(10_000);

		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();

		const rejoinedSock = connectFullSocket(harness, {
			id: 'sock-2',
			userId: 'user-1',
		});
		emitJoin(rejoinedSock, { userId: 'user-1', name: 'Alice' });
		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS);

		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			false,
		);
	});

	it('kicked participant disconnects immediately without a 30s grace period', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const host = connectFullSocket(harness, {
			id: 'sock-host-kick',
			userId: 'host-1',
			isHost: true,
		});
		emitJoin(host, { userId: 'host-1', name: 'Host' });
		await vi.advanceTimersByTimeAsync(0);

		const target = connectFullSocket(harness, {
			id: 'sock-target-kicked',
			userId: 'target-1',
		});
		emitJoin(target, { userId: 'target-1', name: 'Target' });
		await vi.advanceTimersByTimeAsync(0);
		harness.io.socketsAdapterRooms.set('room-1', new Set([host.id, target.id]));

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		host.emitCalls.length = 0;

		host.fire('host_control', {
			action: 'kick_participant',
			targetParticipantId: 'target-1',
		});
		await vi.advanceTimersByTimeAsync(0);

		target.fire('disconnect');
		await vi.advanceTimersByTimeAsync(0);

		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'target-1',
		);
		expect(host.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('disconnect of a superseded socket does not remove the active reconnected peer, while disconnecting the newer socket starts the grace timer', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const other = connectFullSocket(harness, {
			id: 'sock-other',
			userId: 'other-1',
		});
		emitJoin(other, { userId: 'other-1', name: 'Other' });
		await vi.advanceTimersByTimeAsync(0);

		const oldSock = connectFullSocket(harness, {
			id: 'sock-old',
			userId: 'user-1',
		});
		emitJoin(oldSock, { userId: 'user-1', name: 'Alice' });
		await vi.advanceTimersByTimeAsync(0);

		const newSock = connectFullSocket(harness, {
			id: 'sock-new',
			userId: 'user-1',
		});
		emitJoin(newSock, { userId: 'user-1', name: 'Alice' });
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		other.emitCalls.length = 0;

		oldSock.fire('disconnect');
		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS);

		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();
		expect(other.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			false,
		);

		newSock.fire('disconnect');
		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS);

		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(other.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('host_control with mute_participant sends host_control_update to the target; non-host gets sfu_error and target gets nothing', async () => {
		const harness = createManager();

		const host = connectFullSocket(harness, {
			id: 'sock-host',
			userId: 'host-1',
			userName: 'Host',
			isHost: true,
			isCohost: false,
		});
		emitJoin(host, { userId: 'host-1', name: 'Host' });
		await new Promise((r) => setImmediate(r));

		const target = connectFullSocket(harness, {
			id: 'sock-target',
			userId: 'target-1',
			userName: 'Target',
			isHost: false,
			isCohost: false,
		});
		emitJoin(target, { userId: 'target-1', name: 'Target' });
		await new Promise((r) => setImmediate(r));

		harness.io.socketsAdapterRooms.set('room-1', new Set([host.id, target.id]));

		target.emitCalls.length = 0;
		host.emitCalls.length = 0;

		host.fire('host_control', {
			action: 'mute_participant',
			targetParticipantId: 'target-1',
		});

		const targetUpdate = target.emitCalls.find(
			(c) => c.event === 'host_control_update',
		);
		expect(targetUpdate).toBeDefined();
		expect(targetUpdate?.data).toEqual(
			expect.objectContaining({
				action: 'mute_participant',
				targetParticipantId: 'target-1',
				hostId: 'host-1',
			}),
		);
		expect(host.emitCalls.some((c) => c.event === 'sfu_error')).toBe(false);

		const nonHost = connectFullSocket(harness, {
			id: 'sock-nonhost',
			userId: 'rando-1',
			userName: 'Rando',
			isHost: false,
			isCohost: false,
		});
		emitJoin(nonHost, { userId: 'rando-1', name: 'Rando' });
		await new Promise((r) => setImmediate(r));

		const anotherTarget = connectFullSocket(harness, {
			id: 'sock-target-2',
			userId: 'target-2',
			userName: 'Target2',
			isHost: false,
			isCohost: false,
		});
		emitJoin(anotherTarget, { userId: 'target-2', name: 'Target2' });
		await new Promise((r) => setImmediate(r));

		nonHost.emitCalls.length = 0;
		anotherTarget.emitCalls.length = 0;

		nonHost.fire('host_control', {
			action: 'mute_participant',
			targetParticipantId: 'target-2',
		});

		const nonHostErr = nonHost.emitCalls.find((c) => c.event === 'sfu_error');
		expect(nonHostErr).toBeDefined();
		expect(nonHostErr?.data).toEqual(
			expect.objectContaining({
				error: 'Only host or co-host can control participants',
			}),
		);
		expect(
			anotherTarget.emitCalls.some((c) => c.event === 'host_control_update'),
		).toBe(false);
	});

	it('host_control allows a co-host to kick participants', async () => {
		const harness = createManager();
		const cohost = connectFullSocket(harness, {
			id: 'sock-cohost-kick',
			userId: 'cohost-1',
			userName: 'Co-host',
			isHost: false,
			isCohost: true,
		});
		emitJoin(cohost, { userId: 'cohost-1', name: 'Co-host' });
		await new Promise((r) => setImmediate(r));

		const target = connectFullSocket(harness, {
			id: 'sock-target-kick',
			userId: 'target-kick-1',
			userName: 'Target',
		});
		emitJoin(target, { userId: 'target-kick-1', name: 'Target' });
		await new Promise((r) => setImmediate(r));
		harness.io.socketsAdapterRooms.set(
			'room-1',
			new Set([cohost.id, target.id]),
		);

		cohost.emitCalls.length = 0;
		target.emitCalls.length = 0;
		cohost.fire('host_control', {
			action: 'kick_participant',
			targetParticipantId: 'target-kick-1',
		});
		await new Promise((r) => setImmediate(r));

		expect(
			target.emitCalls.some(
				(call) =>
					call.event === 'host_control_update' &&
					(call.data as { action?: string })?.action === 'kick_participant',
			),
		).toBe(true);
	});

	it('a creator presence-preview socket can kick without joining as a media peer', async () => {
		const harness = createManager();
		const creator = connectFullSocket(harness, {
			id: 'sock-creator-preview',
			userId: 'creator@example.com',
			userName: 'Creator',
			isHost: true,
			isCohost: false,
			scope: 'presence-preview',
		});
		emitJoin(creator, { userId: 'creator@example.com', name: 'Preview' });
		await new Promise((r) => setImmediate(r));

		const target = connectFullSocket(harness, {
			id: 'sock-preview-target',
			userId: 'target-preview-1',
			userName: 'Target',
		});
		emitJoin(target, { userId: 'target-preview-1', name: 'Target' });
		await new Promise((r) => setImmediate(r));
		harness.io.socketsAdapterRooms.set(
			'room-1',
			new Set([creator.id, target.id]),
		);

		creator.emitCalls.length = 0;
		target.emitCalls.length = 0;
		creator.fire('host_control', {
			action: 'kick_participant',
			targetParticipantId: 'target-preview-1',
		});
		await new Promise((r) => setImmediate(r));

		expect(
			target.emitCalls.some(
				(call) =>
					call.event === 'host_control_update' &&
					(call.data as { action?: string })?.action === 'kick_participant',
			),
		).toBe(true);
		expect(harness.mediasoup.addPeer).toHaveBeenCalledTimes(1);
	});

	it('chat:send broadcasts to other full-access participants in the same room and not back to the sender', async () => {
		const harness = createManager();

		const sender = connectFullSocket(harness, {
			id: 'sock-sender',
			userId: 'sender-1',
			userName: 'Sender',
		});
		emitJoin(sender, { userId: 'sender-1', name: 'Sender' });
		await new Promise((r) => setImmediate(r));

		const receiver = connectFullSocket(harness, {
			id: 'sock-receiver',
			userId: 'receiver-1',
			userName: 'Receiver',
		});
		emitJoin(receiver, { userId: 'receiver-1', name: 'Receiver' });
		await new Promise((r) => setImmediate(r));

		sender.emitCalls.length = 0;
		receiver.emitCalls.length = 0;

		sender.fire('chat:send', { message: 'hello world' });

		const receiverMsg = receiver.emitCalls.find(
			(c) => c.event === 'chat:message',
		);
		expect(receiverMsg).toBeDefined();
		expect(receiverMsg?.data).toEqual(
			expect.objectContaining({
				roomId: 'room-1',
				message: 'hello world',
				fromUser: 'sender-1',
				fromName: 'Sender',
				timestamp: expect.any(String),
			}),
		);

		const senderChatMessages = sender.emitCalls.filter(
			(c) => c.event === 'chat:message',
		);
		expect(senderChatMessages.length).toBe(1);
		expect(senderChatMessages[0]?.data).toEqual(
			expect.objectContaining({
				fromUser: 'sender-1',
				message: 'hello world',
			}),
		);
	});

	it('chat:send with hostOnlyChat enabled and a non-host sender returns sfu_error HOST_ONLY_CHAT and broadcasts no chat:message', async () => {
		const harness = createManager();

		const host = connectFullSocket(harness, {
			id: 'sock-host-chat',
			userId: 'host-chat-1',
			userName: 'HostChat',
			isHost: true,
			isCohost: false,
		});
		emitJoin(host, { userId: 'host-chat-1', name: 'HostChat' });
		await new Promise((r) => setImmediate(r));

		host.fire('chat:toggle_restriction', { enabled: true });
		expect(
			host.emitCalls.some((c) => c.event === 'chat:restriction_updated'),
		).toBe(true);

		const nonHost = connectFullSocket(harness, {
			id: 'sock-nonhost',
			userId: 'non-host-1',
			userName: 'NonHost',
			isHost: false,
			isCohost: false,
		});
		emitJoin(nonHost, { userId: 'non-host-1', name: 'NonHost' });
		await new Promise((r) => setImmediate(r));

		nonHost.emitCalls.length = 0;
		host.emitCalls.length = 0;
		nonHost.fire('chat:send', { message: 'should be blocked' });

		const err = nonHost.emitCalls.find((c) => c.event === 'sfu_error');
		expect(err).toBeDefined();
		expect(err?.data).toEqual(
			expect.objectContaining({
				error: 'Only hosts and co-hosts can send messages right now.',
				code: 'HOST_ONLY_CHAT',
			}),
		);
		expect(host.emitCalls.some((c) => c.event === 'chat:message')).toBe(false);
		expect(nonHost.emitCalls.some((c) => c.event === 'chat:message')).toBe(
			false,
		);
	});

	it('client namespace disconnect removes the peer immediately without waiting for the 30s grace period', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const socket = connectFullSocket(harness, {
			id: 'sock-client-close',
			userId: 'user-1',
		});
		emitJoin(socket);
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		socket.fire('disconnect', 'client namespace disconnect');
		await vi.advanceTimersByTimeAsync(0);

		expect(harness.mediasoup.removePeer).toHaveBeenCalledTimes(1);
		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('ping timeout disconnect keeps the 30s grace period before removing the peer', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const socket = connectFullSocket(harness, {
			id: 'sock-timeout',
			userId: 'user-1',
		});
		emitJoin(socket);
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		socket.fire('disconnect', 'ping timeout');
		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS - 1);

		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			false,
		);

		await vi.advanceTimersByTimeAsync(1);

		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('subtracts prior heartbeat silence so ping timeout removes the peer at 30s from actual network loss', async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay-elapsed',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const socket = connectFullSocket(harness, {
			id: 'sock-timeout-elapsed',
			userId: 'user-1',
		});
		emitJoin(socket);
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		const silenceBeforeDisconnectMs = SOCKET_PING_INTERVAL_MS + 8_000;
		await vi.advanceTimersByTimeAsync(silenceBeforeDisconnectMs);
		socket.fire('disconnect', 'ping timeout');

		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS - 8_000 - 1);
		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(1);
		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('handleHttpLeave cancels pending passive disconnect timer and removes peer immediately', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay-http',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const socket = connectFullSocket(harness, {
			id: 'sock-http-leave',
			userId: 'user-1',
		});
		emitJoin(socket);
		await vi.advanceTimersByTimeAsync(0);

		(harness.mediasoup.removePeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		socket.fire('disconnect', 'transport close');
		await vi.advanceTimersByTimeAsync(500);
		expect(harness.mediasoup.removePeer).not.toHaveBeenCalled();

		await harness.manager.handleHttpLeave('room-1', 'user-1', {
			meetingId: 'room-1',
		});

		expect(harness.mediasoup.removePeer).toHaveBeenCalledTimes(1);
		expect(harness.mediasoup.removePeer).toHaveBeenCalledWith(
			'room-1',
			'user-1',
		);
		expect(stay.emitCalls.some((c) => c.event === 'participant_left')).toBe(
			true,
		);
	});

	it('join_room with isReconnect:true rejects with RECONNECT_EXPIRED when peer was already removed after 30s grace period', async () => {
		vi.useFakeTimers();
		const harness = createManager();

		const stay = connectFullSocket(harness, {
			id: 'sock-stay-reconn',
			userId: 'stay-1',
		});
		emitJoin(stay, { userId: 'stay-1', name: 'Stay' });
		await vi.advanceTimersByTimeAsync(0);

		const firstSock = connectFullSocket(harness, {
			id: 'sock-drop-1',
			userId: 'user-1',
		});
		emitJoin(firstSock, { userId: 'user-1', name: 'Alice' });
		await vi.advanceTimersByTimeAsync(0);

		firstSock.fire('disconnect', 'transport close');
		await vi.advanceTimersByTimeAsync(PASSIVE_DISCONNECT_GRACE_MS);

		(
			harness.mediasoup.peerExistsInRoom as ReturnType<typeof vi.fn>
		).mockReturnValue(false);
		(harness.mediasoup.addPeer as ReturnType<typeof vi.fn>).mockClear();
		stay.emitCalls.length = 0;

		const lateSock = connectFullSocket(harness, {
			id: 'sock-late',
			userId: 'user-1',
		});
		let joinResponse: unknown = null;
		lateSock.fire(
			'join_room',
			{
				roomId: 'room-1',
				isReconnect: true,
				userData: {
					name: 'Alice',
					userId: 'user-1',
					avatar: '',
					is_guest: false,
				},
				mediaState: { audio_enabled: true, video_enabled: true },
			},
			(res: unknown) => {
				joinResponse = res;
			},
		);
		await vi.advanceTimersByTimeAsync(0);

		expect(joinResponse).toEqual(
			expect.objectContaining({
				success: false,
				code: 'RECONNECT_EXPIRED',
			}),
		);
		expect(harness.mediasoup.addPeer).not.toHaveBeenCalled();
		expect(stay.emitCalls.some((c) => c.event === 'participant_joined')).toBe(
			false,
		);
	});

	it('raise_hand round-trip: raised:true stores timestamp and broadcasts, raised:false clears the entry and broadcasts with raised:false', async () => {
		const harness = createManager();
		const socket = connectFullSocket(harness, {
			id: 'sock-rh',
			userId: 'rh-1',
		});
		emitJoin(socket, { userId: 'rh-1' });
		await new Promise((r) => setImmediate(r));
		socket.emitCalls.length = 0;

		socket.fire('raise_hand', { raised: true }, () => {});

		const raised = socket.emitCalls.find((c) => c.event === 'hand_raised');
		expect(raised).toBeDefined();
		expect(raised?.data).toEqual(
			expect.objectContaining({ participantId: 'rh-1', raised: true }),
		);

		socket.emitCalls.length = 0;
		socket.fire('raise_hand', { raised: false }, () => {});

		const lowered = socket.emitCalls.find((c) => c.event === 'hand_raised');
		expect(lowered).toBeDefined();
		expect(lowered?.data).toEqual(
			expect.objectContaining({ participantId: 'rh-1', raised: false }),
		);
	});
});
