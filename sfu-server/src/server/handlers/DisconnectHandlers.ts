import type { Socket } from 'socket.io';
import { loggers } from '../../utils/logger';
import { publishPresence } from '../PresenceWebhook';
import type { HandlerDeps } from './Handler';
import { isRealParticipant } from './utils';

export function registerDisconnectHandlers(deps: HandlerDeps) {
	return (socket: Socket) => {
		socket.on('disconnect', async () => {
			deps.authManager.cleanupSocket(socket);

			loggers.socketHandler.info(
				'Disconnected: %s (User: %s, Scope: %s)',
				socket.id,
				socket.participantId,
				socket.scope,
			);

			const roomId = socket.roomId;
			const participantId = socket.participantId;

			if (roomId && participantId) {
				try {
					deps.registry.removeSocket(roomId, socket.id);

					if (socket.scope === 'full') {
						// Check if this is a stale/old socket from before a reconnect.
						// If a newer socket exists for the same participant, don't immediately remove the peer.
						// Instead, schedule a cleanup after a grace period to handle race conditions.
						const isCurrentSocket = deps.registry.isCurrentParticipantSocket(roomId, participantId, socket.id);

						if (!isCurrentSocket) {
							// This is an old socket from a previous connection.
							// Delay cleanup to allow the new reconnection to fully establish.
							// If a new socket has already established, it will update the binding,
							// and this old socket's cleanup will be a no-op after the grace period.
							loggers.socketHandler.debug(
								'Old socket disconnected for %s (new socket may be active). Scheduling cleanup.',
								participantId,
							);

							setTimeout(async () => {
								try {
									// Check again - if a new connection has been established,
									// the registry binding will have been updated and this will return false
									const isStillCurrent = deps.registry.isCurrentParticipantSocket(roomId, participantId, socket.id);
									if (isStillCurrent) {
										// No new connection was established, clean up the peer
										await deps.mediasoup.removePeer(roomId, participantId);
										void publishPresence(
											deps.mediasoup,
											roomId,
											socket.meetingId,
											socket.site,
											socket.presenceHostName,
											socket.presenceCallbackUrl,
										);

										if (isRealParticipant(participantId)) {
											deps.registry.emitParticipantEvent(
												roomId,
												'participant_left',
												participantId,
											);
										}

										loggers.socketHandler.info(
											'Cleaned up stale peer %s from room %s after grace period',
											participantId,
											roomId,
										);
									} else {
										loggers.socketHandler.debug(
											'New socket exists for %s, skipping stale cleanup',
											participantId,
										);
									}
								} catch (error) {
									loggers.socketHandler.warn(
										'Error during delayed stale socket cleanup for %s: %s',
										participantId,
										(error as Error).message,
									);
								}
							}, 5000); // 5 second grace period for reconnection
						} else {
							// This is the current socket, remove peer immediately
							await deps.mediasoup.removePeer(roomId, participantId);
							void publishPresence(
								deps.mediasoup,
								roomId,
								socket.meetingId,
								socket.site,
								socket.presenceHostName,
								socket.presenceCallbackUrl,
							);

							if (isRealParticipant(participantId)) {
								deps.registry.emitParticipantEvent(
									roomId,
									'participant_left',
									participantId,
								);
							}

							if (deps.registry.hasRaisedHand(roomId, participantId)) {
								deps.registry.clearRaisedHand(roomId, participantId);
								deps.registry.emitToFullAccessParticipants(
									roomId,
									'hand_raised',
									{
										participantId,
										raised: false,
										timestamp: new Date().toISOString(),
									},
								);
							}

							loggers.socketHandler.info(
								'Cleaned up user %s from room %s',
								participantId,
								roomId,
							);
						}
					}

					if (deps.registry.isEmpty(roomId)) {
						deps.registry.cleanupRoom(roomId);
						deps.mediasoup.closeRoom(roomId);
					}
				} catch (error) {
					loggers.socketHandler.error('Error handling disconnect: %s', error);
				}
			}
		});
	};
}
