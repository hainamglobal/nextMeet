import type { Socket } from 'socket.io';
import type { UserData } from '../../types';
import { loggers } from '../../utils/logger';
import { publishPresence } from '../PresenceWebhook';
import type { HandlerDeps } from './Handler';
import {
	cleanupRoomIfIdle,
	finalizeParticipantDeparture,
	getRoomId,
	isRealParticipant,
} from './utils';

export function registerRoomJoinHandlers(deps: HandlerDeps) {
	async function handleJoinRoom(
		socket: Socket,
		data: {
			roomId: string;
			participantId: string;
			userData: UserData;
			isReconnect?: boolean;
		},
	): Promise<void> {
		const { roomId, participantId, userData, isReconnect } = data;

		try {
			if (socket.meetingId && socket.meetingId !== roomId) {
				throw new Error(
					`Room ID mismatch: token has ${socket.meetingId}, trying to join ${roomId}`,
				);
			}

			const scopedRoomId = getRoomId(socket);

			if (
				isReconnect &&
				socket.scope === 'full' &&
				!deps.mediasoup.peerExistsInRoom(scopedRoomId, participantId)
			) {
				const expiredError = new Error(
					'Phiên kết nối cuộc họp đã hết hạn do mất mạng quá 30 giây. Bạn đã rời khỏi phòng họp.',
				) as Error & { code?: string };
				expiredError.code = 'RECONNECT_EXPIRED';
				throw expiredError;
			}

			await deps.mediasoup.createRoom(
				scopedRoomId,
				(roomIdInner, participantIds) => {
					deps.registry.emitToFullAccessParticipants(
						roomIdInner,
						'active_speaker',
						{ participantIds },
					);
				},
			);

			socket.join(scopedRoomId);

			if (!socket.meetingId) {
				socket.meetingId = roomId;
			}
			socket.roomId = scopedRoomId;
			socket.participantId = participantId;

			if (socket.scope === 'full') {
				deps.registry.cancelDisconnectTimer(scopedRoomId, participantId);
				deps.registry.addFullAccessSocket(scopedRoomId, socket.id);
				deps.registry.bindParticipantSocket(
					scopedRoomId,
					participantId,
					socket.id,
				);
				deps.mediasoup.addPeer(scopedRoomId, participantId, userData);
				void publishPresence(
					deps.mediasoup,
					scopedRoomId,
					roomId,
					socket.site,
					socket.presenceHostName,
					socket.presenceCallbackUrl,
				);

				if (isRealParticipant(userData.userId)) {
					deps.registry.emitParticipantEvent(
						scopedRoomId,
						'participant_joined',
						participantId,
						userData,
					);
				}

				loggers.socketHandler.info(
					'User %s joined room %s with media state: audio=%s, video=%s',
					participantId,
					scopedRoomId,
					userData.audio_enabled,
					userData.video_enabled,
				);
			} else if (socket.scope === 'presence-preview') {
				deps.registry.addPreviewSocket(scopedRoomId, socket.id);

				loggers.socketHandler.info(
					'Preview user %s observing room %s (not added as peer)',
					participantId,
					scopedRoomId,
				);
			}

			socket.emit('existing_raised_hands', {
				hands: deps.registry.getRaisedHands(scopedRoomId) as unknown as Record<
					string,
					boolean
				>,
			});
		} catch (error) {
			loggers.socketHandler.error(
				'Error in handleJoinRoom for user %s: %s',
				participantId,
				(error as Error).message,
			);
			throw error;
		}
	}

	return (socket: Socket) => {
		socket.on('join_room', async (data, callback) => {
			try {
				const { roomId, userData, mediaState, isReconnect } = data;
				await handleJoinRoom(socket, {
					roomId,
					participantId: socket.userId,
					isReconnect: Boolean(isReconnect),
					userData: {
						name: userData.name,
						userId: userData.userId,
						avatar: userData.avatar,
						audio_enabled: mediaState.audio_enabled,
						video_enabled: mediaState.video_enabled,
						is_guest: userData.is_guest,
					},
				});
				callback({ success: true });
			} catch (error) {
				const err = error as Error & { code?: string };
				loggers.socketHandler.error('Error joining room: %s', err.message);
				callback({
					success: false,
					error: err.message,
					...(err.code ? { code: err.code } : {}),
				});
			}
		});

		socket.on('leave_room', async (data, callback) => {
			const roomId =
				socket.roomId || (data?.roomId ? getRoomId(socket) : undefined);
			const participantId = socket.participantId;
			if (roomId && participantId) {
				try {
					// A delayed disconnect from an older connection must not remove a
					// peer that has already reconnected with the same participant id.
					if (
						!deps.registry.isCurrentParticipantSocket(
							roomId,
							participantId,
							socket.id,
						)
					) {
						deps.registry.removeSocket(roomId, socket.id);
						cleanupRoomIfIdle(deps, roomId);
						if (typeof callback === 'function') callback({ success: true });
						return;
					}
					socket.explicitLeave = true;
					deps.registry.cancelDisconnectTimer(roomId, participantId);
					deps.registry.removeSocket(roomId, socket.id);
					await finalizeParticipantDeparture(
						deps,
						socket,
						roomId,
						participantId,
					);

					socket.leave(roomId);
					socket.roomId = undefined;
					cleanupRoomIfIdle(deps, roomId);
					loggers.socketHandler.info('%s left room %s', participantId, roomId);
					if (typeof callback === 'function') callback({ success: true });
				} catch (e) {
					loggers.socketHandler.warn(
						'leave_room cleanup failed: %s',
						(e as Error).message,
					);
					if (typeof callback === 'function') {
						callback({ success: false, error: (e as Error).message });
					}
				}
			} else if (typeof callback === 'function') {
				callback({ success: true });
			}
		});
	};
}
