import type { Socket } from 'socket.io';
import { loggers } from '../../utils/logger';
import type { HandlerDeps } from './Handler';
import { cleanupRoomIfIdle, finalizeParticipantDeparture } from './utils';

export const PASSIVE_DISCONNECT_GRACE_MS = 30_000;
export const SOCKET_PING_INTERVAL_MS = 3_000;
export const SOCKET_PING_TIMEOUT_MS = 8_000;

export function computePassiveDisconnectGraceMs(
	socket: Pick<Socket, 'lastSeenAt'>,
	now = Date.now(),
): number {
	const lastSeenAt = socket.lastSeenAt;
	if (typeof lastSeenAt !== 'number' || !Number.isFinite(lastSeenAt)) {
		return PASSIVE_DISCONNECT_GRACE_MS;
	}
	const elapsedSinceLastSeen = Math.max(0, now - lastSeenAt);
	const silentDurationMs = Math.max(
		0,
		elapsedSinceLastSeen - SOCKET_PING_INTERVAL_MS,
	);
	return Math.max(0, PASSIVE_DISCONNECT_GRACE_MS - silentDurationMs);
}

export function registerDisconnectHandlers(deps: HandlerDeps) {
	return (socket: Socket) => {
		socket.on('disconnect', async (reason?: string) => {
			deps.authManager.cleanupSocket(socket);

			loggers.socketHandler.info(
				'Disconnected: %s (User: %s, Scope: %s, Reason: %s)',
				socket.id,
				socket.participantId,
				socket.scope,
				reason ?? 'unknown',
			);

			const roomId = socket.roomId;
			const participantId = socket.participantId;

			if (roomId && participantId) {
				try {
					const wasCurrentSocket = deps.registry.isCurrentParticipantSocket(
						roomId,
						participantId,
						socket.id,
					);
					deps.registry.removeSocket(roomId, socket.id);

					if (socket.scope === 'full') {
						if (!wasCurrentSocket) {
							loggers.socketHandler.debug(
								'Stale socket %s disconnected for %s, keeping active peer',
								socket.id,
								participantId,
							);
							cleanupRoomIfIdle(deps, roomId);
							return;
						}

						const isExplicitDisconnect =
							Boolean(socket.explicitLeave) ||
							reason === 'client namespace disconnect';

						if (isExplicitDisconnect) {
							deps.registry.cancelDisconnectTimer(roomId, participantId);
							await finalizeParticipantDeparture(
								deps,
								socket,
								roomId,
								participantId,
							);
							loggers.socketHandler.info(
								'Cleaned up user %s from room %s immediately (explicit leave/kick, reason=%s)',
								participantId,
								roomId,
								reason ?? 'unknown',
							);
							cleanupRoomIfIdle(deps, roomId);
							return;
						}

						const graceDelayMs = computePassiveDisconnectGraceMs(socket);
						const graceSocketMeta = {
							meetingId: socket.meetingId,
							site: socket.site,
							presenceHostName: socket.presenceHostName,
							presenceCallbackUrl: socket.presenceCallbackUrl,
						};

						loggers.socketHandler.info(
							'Passive disconnect for %s in room %s (reason=%s); holding peer for %dms grace period',
							participantId,
							roomId,
							reason ?? 'unknown',
							graceDelayMs,
						);

						const timer = setTimeout(async () => {
							try {
								deps.registry.cancelDisconnectTimer(roomId, participantId);
								if (deps.registry.hasParticipantSocket(roomId, participantId)) {
									loggers.socketHandler.debug(
										'Participant %s reconnected in room %s before grace expiry',
										participantId,
										roomId,
									);
									return;
								}

								await finalizeParticipantDeparture(
									deps,
									graceSocketMeta,
									roomId,
									participantId,
								);
								cleanupRoomIfIdle(deps, roomId);
								loggers.socketHandler.info(
									'Cleaned up user %s from room %s after %dms grace period',
									participantId,
									roomId,
									graceDelayMs,
								);
							} catch (error) {
								loggers.socketHandler.warn(
									'Error during grace-period cleanup for %s: %s',
									participantId,
									(error as Error).message,
								);
							}
						}, graceDelayMs);

						deps.registry.scheduleDisconnectTimer(roomId, participantId, timer);
						return;
					}

					cleanupRoomIfIdle(deps, roomId);
				} catch (error) {
					loggers.socketHandler.error('Error handling disconnect: %s', error);
				}
			}
		});
	};
}
