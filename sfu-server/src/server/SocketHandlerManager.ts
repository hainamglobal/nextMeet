import type { Server } from 'socket.io';
import type { MediasoupManager } from '../mediasoup/MediasoupManager';
import type { ClientToServerEvents, ServerToClientEvents } from '../types';
import { RateLimiter } from '../utils/rateLimiter';
import type { AuthManager } from './AuthManager';
import { registerAuthHandlers } from './handlers/AuthHandlers';
import { registerChatHandlers } from './handlers/ChatHandlers';
import { registerConsumerHandlers } from './handlers/ConsumerHandlers';
import { registerDisconnectHandlers } from './handlers/DisconnectHandlers';
import { registerErrorHandlers } from './handlers/ErrorHandlers';
import type { HandlerDeps } from './handlers/Handler';
import { registerHostControlHandlers } from './handlers/HostControlHandlers';
import { registerMediaControlHandlers } from './handlers/MediaControlHandlers';
import { registerProducerHandlers } from './handlers/ProducerHandlers';
import { registerRaiseHandHandlers } from './handlers/RaiseHandHandlers';
import { registerReactionHandlers } from './handlers/ReactionHandlers';
import { registerRoomJoinHandlers } from './handlers/RoomJoinHandlers';
import { registerRoomQueryHandlers } from './handlers/RoomQueryHandlers';
import { registerScreenShareHandlers } from './handlers/ScreenShareHandlers';
import {
	cleanupRoomIfIdle,
	finalizeParticipantDeparture,
	findSocketByParticipantId,
} from './handlers/utils';
import { registerWebRtcTransportHandlers } from './handlers/WebRtcTransportHandlers';
import { RoomRegistry } from './RoomRegistry';

export class SocketHandlerManager {
	private io: Server<ClientToServerEvents, ServerToClientEvents>;
	private mediasoup: MediasoupManager;
	private authManager: AuthManager;
	private registry: RoomRegistry;
	private rateLimiter: RateLimiter;
	private registerHandlers: ((socket: import('socket.io').Socket) => void)[];

	private deps: HandlerDeps;

	constructor(
		io: Server<ClientToServerEvents, ServerToClientEvents>,
		mediasoup: MediasoupManager,
		authManager: AuthManager,
	) {
		this.io = io;
		this.mediasoup = mediasoup;
		this.authManager = authManager;
		this.rateLimiter = new RateLimiter();
		this.registry = new RoomRegistry(io);

		this.deps = {
			io,
			registry: this.registry,
			mediasoup,
			authManager,
			rateLimiter: this.rateLimiter,
		};
		const deps = this.deps;

		this.registerHandlers = [
			registerAuthHandlers(deps),
			registerRoomJoinHandlers(deps),
			registerRoomQueryHandlers(deps),
			registerWebRtcTransportHandlers(deps),
			registerProducerHandlers(deps),
			registerConsumerHandlers(deps),
			registerMediaControlHandlers(deps),
			registerHostControlHandlers(deps),
			registerScreenShareHandlers(deps),
			registerChatHandlers(deps),
			registerReactionHandlers(deps),
			registerRaiseHandHandlers(deps),
			registerDisconnectHandlers(deps),
			registerErrorHandlers(deps),
		];

		this.mediasoup.onNetworkQualityUpdate((roomId, peerId, quality) => {
			this.registry.emitToFullAccessParticipants(
				roomId,
				'network_quality_update',
				{
					participantId: peerId,
					quality,
				},
			);
		});
	}

	setupSocketHandlers(): void {
		this.io.use((socket, next) => {
			this.authManager.authenticateSocket(socket);
			next();
		});

		this.io.on('connection', (socket) => {
			socket.lastSeenAt = Date.now();
			const touchLastSeen = () => {
				socket.lastSeenAt = Date.now();
			};
			socket.conn?.on?.('heartbeat', touchLastSeen);
			socket.conn?.on?.('packet', (packet: { type?: string }) => {
				if (!packet || packet.type === 'pong' || packet.type === 'message') {
					touchLastSeen();
				}
			});

			socket.use((_packet, next) => {
				touchLastSeen();
				if (this.authManager.isTokenExpired(socket)) {
					this.authManager.triggerTokenExpiry(socket, 'middleware_guard');
					return;
				}
				next();
			});

			for (const register of this.registerHandlers) {
				register(socket);
			}
		});
	}

	async handleHttpLeave(
		roomId: string,
		participantId: string,
		meta: {
			meetingId: string;
			site?: string;
			presenceHostName?: string;
			presenceCallbackUrl?: string;
		},
	): Promise<void> {
		this.registry.cancelDisconnectTimer(roomId, participantId);

		const boundSocket = findSocketByParticipantId(
			this.io,
			roomId,
			participantId,
		);
		if (boundSocket) {
			boundSocket.explicitLeave = true;
			this.registry.removeSocket(roomId, boundSocket.id);
			boundSocket.leave(roomId);
			boundSocket.roomId = undefined;
			boundSocket.disconnect(true);
		}

		if (boundSocket || this.mediasoup.peerExistsInRoom(roomId, participantId)) {
			await finalizeParticipantDeparture(
				this.deps,
				meta,
				roomId,
				participantId,
			);
			cleanupRoomIfIdle(this.deps, roomId);
		}
	}
}
