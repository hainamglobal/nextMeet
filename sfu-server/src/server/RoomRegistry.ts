import type { Server, Socket } from 'socket.io';
import type {
	ClientToServerEvents,
	ServerToClientEvents,
	UserData,
} from '../types';

export class RoomRegistry {
	private io: Server<ClientToServerEvents, ServerToClientEvents>;
	private fullAccessSockets: Map<string, Set<string>> = new Map();
	private previewSockets: Map<string, Set<string>> = new Map();
	private raisedHands: Record<string, Record<string, string>> = {};
	private hostOnlyChat: Record<string, boolean> = {};
	private participantSockets: Map<string, Map<string, string>> = new Map();
	private disconnectTimers: Map<string, Map<string, NodeJS.Timeout>> = new Map();

	constructor(io: Server<ClientToServerEvents, ServerToClientEvents>) {
		this.io = io;
	}

	addFullAccessSocket(roomId: string, socketId: string): void {
		const set = this.fullAccessSockets.get(roomId) ?? new Set<string>();
		set.add(socketId);
		this.fullAccessSockets.set(roomId, set);
	}

	bindParticipantSocket(roomId: string, participantId: string, socketId: string): void {
		const bindings = this.participantSockets.get(roomId) ?? new Map<string, string>();
		bindings.set(participantId, socketId);
		this.participantSockets.set(roomId, bindings);
	}

	isCurrentParticipantSocket(roomId: string, participantId: string, socketId: string): boolean {
		return this.participantSockets.get(roomId)?.get(participantId) === socketId;
	}

	hasParticipantSocket(roomId: string, participantId: string): boolean {
		return Boolean(this.participantSockets.get(roomId)?.get(participantId));
	}

	scheduleDisconnectTimer(
		roomId: string,
		participantId: string,
		timer: NodeJS.Timeout,
	): void {
		this.cancelDisconnectTimer(roomId, participantId);
		const timers =
			this.disconnectTimers.get(roomId) ?? new Map<string, NodeJS.Timeout>();
		timers.set(participantId, timer);
		this.disconnectTimers.set(roomId, timers);
	}

	cancelDisconnectTimer(roomId: string, participantId: string): void {
		const timers = this.disconnectTimers.get(roomId);
		if (!timers) return;
		const existing = timers.get(participantId);
		if (existing) {
			clearTimeout(existing);
			timers.delete(participantId);
		}
		if (timers.size === 0) {
			this.disconnectTimers.delete(roomId);
		}
	}

	hasPendingDisconnects(roomId: string): boolean {
		return (this.disconnectTimers.get(roomId)?.size ?? 0) > 0;
	}

	addPreviewSocket(roomId: string, socketId: string): void {
		const set = this.previewSockets.get(roomId) ?? new Set<string>();
		set.add(socketId);
		this.previewSockets.set(roomId, set);
	}

	removeSocket(roomId: string, socketId: string): void {
		this.fullAccessSockets.get(roomId)?.delete(socketId);
		this.previewSockets.get(roomId)?.delete(socketId);
		const bindings = this.participantSockets.get(roomId);
		if (bindings) {
			for (const [participantId, boundSocketId] of bindings) {
				if (boundSocketId === socketId) bindings.delete(participantId);
			}
		}
	}

	setRaisedHand(roomId: string, peerId: string, isoTimestamp: string): void {
		if (!this.raisedHands[roomId]) this.raisedHands[roomId] = {};
		this.raisedHands[roomId][peerId] = isoTimestamp;
	}

	clearRaisedHand(roomId: string, peerId: string): void {
		delete this.raisedHands[roomId]?.[peerId];
	}

	getRaisedHands(roomId: string): Record<string, string> {
		return this.raisedHands[roomId] ?? {};
	}

	hasRaisedHand(roomId: string, peerId: string): boolean {
		return Boolean(this.raisedHands[roomId]?.[peerId]);
	}

	setHostOnlyChat(roomId: string, enabled: boolean): void {
		this.hostOnlyChat[roomId] = enabled;
	}

	isHostOnlyChat(roomId: string): boolean {
		return Boolean(this.hostOnlyChat[roomId]);
	}

	isEmpty(roomId: string): boolean {
		const fullAccessCount = this.fullAccessSockets.get(roomId)?.size ?? 0;
		const previewCount = this.previewSockets.get(roomId)?.size ?? 0;
		return fullAccessCount === 0 && previewCount === 0;
	}

	cleanupRoom(roomId: string): void {
		this.fullAccessSockets.delete(roomId);
		this.previewSockets.delete(roomId);
		delete this.raisedHands[roomId];
		delete this.hostOnlyChat[roomId];
		this.participantSockets.delete(roomId);
		const timers = this.disconnectTimers.get(roomId);
		if (timers) {
			for (const timer of timers.values()) {
				clearTimeout(timer);
			}
			this.disconnectTimers.delete(roomId);
		}
	}

	emitToFullAccessParticipants(
		roomId: string,
		event: string,
		data: unknown,
	): void {
		this.emitToScope(this.fullAccessSockets.get(roomId), event, data);
	}

	emitToPreviewParticipants(
		roomId: string,
		event: string,
		data: unknown,
	): void {
		this.emitToScope(this.previewSockets.get(roomId), event, data);
	}

	emitParticipantEvent(
		roomId: string,
		event: 'participant_joined' | 'participant_left',
		participantId: string,
		userData?: UserData,
	): void {
		if (event === 'participant_joined' && userData) {
			this.emitToFullAccessParticipants(roomId, event, {
				roomId,
				participantId,
				userData,
			});
		} else if (event === 'participant_left') {
			this.emitToFullAccessParticipants(roomId, event, {
				roomId,
				participantId,
			});
		}

		if (!participantId.startsWith('preview-')) {
			if (event === 'participant_joined' && userData) {
				this.emitToPreviewParticipants(roomId, event, {
					roomId,
					participantId,
					userData: {
						name: userData.name,
						avatar: userData.avatar,
					} as UserData,
				});
			} else if (event === 'participant_left') {
				this.emitToPreviewParticipants(roomId, event, {
					roomId,
					participantId,
				});
			}
		}
	}

	private emitToScope(
		socketIds: Set<string> | undefined,
		event: string,
		data: unknown,
	): void {
		if (!socketIds) return;
		for (const socketId of socketIds) {
			const socket: Socket | undefined = this.io.sockets.sockets.get(socketId);
			if (socket) {
				// biome-ignore lint/suspicious/noExplicitAny: Internal utility method for type-safe event emission
				(socket as any).emit(event, data);
			}
		}
	}
}
