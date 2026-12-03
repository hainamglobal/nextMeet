import { frappeRequest, toast } from "frappe-ui";
import type { Ref } from "vue";
import type { Router } from "vue-router";
import { session } from "../data/session";
import { clearGuestSession } from "../utils/guestSession";
import type { TransportManager } from "../utils/media/TransportManager";
import type { SFUClient } from "../utils/SFUClient";
import type { ChatStore } from "./useChatStore";
import type { ConnectionState } from "./useConnectionState";
import type { CurrentUser } from "./useCurrentUser";
import type { GridLayout } from "./useGridLayout";
import type { LobbyStore } from "./useLobbyStore";
import type { MediaState } from "./useMediaState";
import type { ParticipantStore } from "./useParticipantStore";
import type { RaiseHandStore } from "./useRaiseHandStore";
import type { ReactionStore } from "./useReactionStore";

interface LobbyActions {
	approveUser: (userId: string) => Promise<void>;
	approveAllUsers: () => Promise<void>;
	rejectUser: (userId: string) => Promise<void>;
}

interface MediaControlsActions {
	initializeCamera: () => Promise<void>;
	applySpeakerDevice: () => Promise<void>;
	switchInputDevice: (
		type: "camera" | "microphone" | "speaker",
		deviceId: string,
	) => Promise<void>;
}

interface ProducerLike {
	id: string;
	track: MediaStreamTrack | null;
	replaceTrack?: (opts: { track: MediaStreamTrack }) => Promise<void>;
	pause?: () => void;
	resume?: () => void;
	close?: () => void;
}

interface MediaHandlerLike {
	audioProducer: ProducerLike | null;
	videoProducer: ProducerLike | null;
	screenProducer: ProducerLike | null;
	setProducers: (producers: Record<string, unknown>) => void;
	stopScreenShare: () => void;
}

interface VideoManagerLike {
	audioElements: Map<string, HTMLAudioElement>;
}

interface SFUMeetingManagerLike {
	sfuClient: SFUClient;
	transportManager: TransportManager | null;
	mediaHandler: MediaHandlerLike | null;
	videoManager: VideoManagerLike | null;
}

export type MeetingDocLike = {
	doc: { banned_users?: Array<{ user: string }> } | null | undefined;
	setValue: { submit: (data: Record<string, unknown>) => Promise<unknown> };
	reload: () => Promise<void>;
	[key: string]: unknown;
};

interface SFUConnectionActions {
	sfuManager: Ref<SFUMeetingManagerLike | null>;
	sfuClient: SFUClient;
	joinMeetingRoom: () => Promise<void>;
	handleGuestJoinResult: (
		joinResult: Record<string, unknown>,
		guestName: string,
	) => Promise<void>;
}

interface MeetingHandlersDeps {
	connectionState: ConnectionState;
	mediaState: MediaState;
	participantStore: ParticipantStore;
	chatStore: ChatStore;
	lobbyStore: LobbyStore;
	reactionStore: ReactionStore;
	raiseHandStore: RaiseHandStore;
	gridLayout: GridLayout;
	currentUser: CurrentUser;
	sfuConnection: SFUConnectionActions;
	mediaControls: MediaControlsActions;
	lobby: LobbyActions;
	meetingDoc: MeetingDocLike;
	meetingId: string;
	isCurrentUserHost: Ref<boolean>;
	isPeopleOpen: Ref<boolean>;
	notifiedLobbyUsers: Ref<Set<string>>;
	router: Router;
}

export function useMeetingHandlers(deps: MeetingHandlersDeps) {
	const resetToPreview = async () => {
		deps.connectionState.connectionError = null;
		deps.connectionState.isConnecting = false;
		deps.connectionState.isInPreview = true;
	};

	const joinMeetingFromPreview = async () => {
		await deps.sfuConnection.joinMeetingRoom();
	};

	const handleGuestJoinComplete = async ({
		guestName,
		joinResult,
	}: {
		guestName: string;
		joinResult: Record<string, unknown>;
	}) => {
		const guestId =
			(joinResult?.guest_id as string) ||
			(deps.connectionState.guestId as string);
		const resolvedGuestName = guestName || localStorage.getItem("guest_name");

		if (guestId && resolvedGuestName) {
			deps.currentUser.setCurrentUser({
				user_id: guestId,
				name: resolvedGuestName,
				full_name: resolvedGuestName,
				avatar: null,
				is_guest: true,
			});
		}

		await deps.sfuConnection.handleGuestJoinResult(
			joinResult,
			resolvedGuestName || "",
		);
	};

	const cancelOwnJoinRequest = async () => {
		const guestId =
			deps.connectionState.guestId || sessionStorage.getItem("guest_id");
		await frappeRequest({
			url: "meet.api.meeting.cancel_join_request",
			params: {
				meeting_id: deps.meetingId,
				...(guestId ? { guest_id: guestId } : {}),
			},
		});
	};

	const leaveWaitingRoom = async () => {
		try {
			await cancelOwnJoinRequest();
		} catch (error) {
			console.warn("Failed to cancel waiting room request:", error);
		}
		clearGuestSession(deps.meetingId);
		deps.lobbyStore.isWaitingForApproval = false;
		deps.lobbyStore.isJoinRequestRejected = false;
		deps.lobbyStore.isInLobby = false;
		deps.router.push({ name: "Home" });
	};

	const leaveLobby = async () => {
		if (deps.lobbyStore.isWaitingForApproval) {
			try {
				await cancelOwnJoinRequest();
			} catch (error) {
				console.warn("Failed to cancel waiting room request:", error);
			}
		}
		clearGuestSession(deps.meetingId);
		deps.lobbyStore.isInLobby = false;
		deps.lobbyStore.isWaitingForApproval = false;
		deps.lobbyStore.lobbyParticipantCount = 0;
		deps.router.push({ name: "Home" });
	};

	const goHome = () => {
		clearGuestSession(deps.meetingId);
		deps.lobbyStore.isJoinRequestRejected = false;
		deps.lobbyStore.isInLobby = false;
		deps.router.push({ name: "Home" });
	};

	const tryJoinAgain = async () => {
		deps.lobbyStore.isJoinRequestRejected = false;

		// Reset connection error and state before retrying
		deps.connectionState.connectionError = null;
		deps.connectionState.isConnecting = false;

		const isGuestSession =
			!session.isLoggedIn ||
			Boolean(deps.currentUser.currentUser.value?.is_guest) ||
			(!deps.currentUser.currentUser.value?.user_id &&
				!deps.connectionState.guestAuthToken);
		if (isGuestSession) {
			deps.connectionState.guestId = null;
			deps.connectionState.guestAuthToken = null;
			deps.connectionState.guestSfuUrl = null;
			deps.connectionState.guestSfuPort = null;
			clearGuestSession(deps.meetingId);
			if (!session.isLoggedIn || deps.currentUser.currentUser.value?.is_guest) {
				deps.currentUser.resetCurrentUser();
			}
			deps.connectionState.isInPreview = true;
			return;
		}

		// Return to preview first to reset state, then attempt rejoin
		deps.connectionState.isInPreview = true;

		// Wait a moment for UI to update, then try to rejoin
		setTimeout(async () => {
			try {
				await deps.sfuConnection.joinMeetingRoom();
			} catch (error) {
				console.error("Failed to rejoin meeting:", error);
				const errorStr = String(error).toLowerCase();

				// If permission/session error, redirect to login
				if (
					errorStr.includes("whitelist") ||
					errorStr.includes("permission") ||
					errorStr.includes("not authenticated") ||
					errorStr.includes("session expired")
				) {
					window.location.href = `/login?redirect-to=${encodeURIComponent(window.location.pathname)}`;
				}
			}
		}, 300);
	};

	const toggleChat = () => {
		deps.chatStore.isChatOpen = !deps.chatStore.isChatOpen;
		if (deps.chatStore.isChatOpen) {
			deps.chatStore.hasUnreadMessages = false;
			deps.isPeopleOpen.value = false;
		}
	};

	const handleMuteParticipant = async (participantId: string) => {
		try {
			if (deps.sfuConnection.sfuManager.value?.sfuClient) {
				deps.sfuConnection.sfuManager.value.sfuClient.sendEvent(
					"host_control",
					{
						action: "mute_participant",
						targetParticipantId: participantId,
					},
				);
			}
		} catch (error) {
			console.error("Failed to mute participant:", error);
		}
	};

	const handleKickParticipant = async (participantId: string, ban = false) => {
		if (ban) {
			try {
				await frappeRequest({
					url: "meet.api.meeting.ban_meeting_participant",
					params: {
						meeting_id: deps.meetingId,
						user_id: participantId,
						guest_id: deps.connectionState.guestId || undefined,
					},
				});
			} catch (error) {
				console.error("Failed to ban participant:", error);
				toast.error("Không thể chặn người tham gia quay lại cuộc họp");
				return;
			}
		}

		try {
			if (!deps.sfuConnection.sfuManager.value?.sfuClient) {
				throw new Error("Meeting connection is unavailable");
			}
			deps.sfuConnection.sfuManager.value.sfuClient.sendEvent(
				"host_control",
				{
					action: "kick_participant",
					targetParticipantId: participantId,
				},
			);
		} catch (error) {
			console.error("Failed to kick participant:", error);
			toast.error("Không thể xóa người tham gia khỏi cuộc họp");
		}
	};

	const handleLowerHand = async (participantId: string) => {
		try {
			if (deps.sfuConnection.sfuManager.value?.sfuClient) {
				deps.sfuConnection.sfuManager.value.sfuClient.sendEvent(
					"host_control",
					{
						action: "lower_hand",
						targetParticipantId: participantId,
					},
				);
			}
		} catch (error) {
			console.error("Failed to lower hand:", error);
		}
	};

	const handlePromoteToCohost = async (participantId: string) => {
		try {
			const response = await frappeRequest({
				url: "meet.api.meeting.promote_to_cohost",
				params: {
					meeting_id: deps.meetingId,
					user_id: participantId,
				},
			});

			if ((response as { meeting_id?: string })?.meeting_id) {
				toast.success("Đã chỉ định người dùng làm đồng chủ phòng");
				await deps.meetingDoc.reload();
			}
		} catch (error) {
			console.error("Failed to promote participant:", error);
			toast.error("Không thể chỉ định người dùng làm đồng chủ phòng");
		}
	};

	const handleApproveLobbyUser = async (participantId: string) => {
		try {
			await deps.lobby.approveUser(participantId);
			deps.notifiedLobbyUsers.value.add(participantId);
		} catch (error) {
			console.error("Failed to approve lobby user:", error);
		}
	};

	const handleApproveAllLobbyUsers = async (participantIds: string[]) => {
		try {
			await deps.lobby.approveAllUsers();
			for (const userId of participantIds) {
				deps.notifiedLobbyUsers.value.add(userId);
			}
		} catch (error) {
			console.error("Failed to approve all lobby users:", error);
		}
	};

	const handleRejectLobbyUser = async (participantId: string) => {
		try {
			await deps.lobby.rejectUser(participantId);
			deps.notifiedLobbyUsers.value.add(participantId);
		} catch (error) {
			console.error("Failed to reject lobby user:", error);
		}
	};

	const handleNotificationClick = () => {
		if (!deps.chatStore.isChatOpen) {
			toggleChat();
		}
	};

	const toggleFullscreen = async () => {
		try {
			if (!document.fullscreenElement) {
				document.body?.requestFullscreen?.();
			} else {
				document.exitFullscreen?.();
			}
		} catch (error) {
			console.error("Failed to toggle fullscreen:", error);
		}
	};

	const handleReportProblem = async () => {
		const { openProblemReportEmail } = await import(
			"../utils/diagnostics/problemReport"
		);
		await openProblemReportEmail({
			meetingId: deps.meetingId,
			networkQuality: deps.connectionState.networkQuality,
			localStream: deps.mediaState.localStream,
			transportManager:
				deps.sfuConnection.sfuManager.value?.transportManager || null,
			sfuClient: deps.sfuConnection.sfuClient,
		});
	};

	const handleDeviceChanged = async (event: Record<string, unknown>) => {
		if (typeof event.type !== "string" || typeof event.deviceId !== "string") {
			return;
		}

		try {
			await deps.mediaControls.switchInputDevice(
				event.type as "camera" | "microphone" | "speaker",
				event.deviceId,
			);
		} catch (error) {
			console.error("Failed to update media with new device:", error);
		}
	};

	return {
		resetToPreview,
		joinMeetingFromPreview,
		handleGuestJoinComplete,
		leaveWaitingRoom,
		leaveLobby,
		goHome,
		tryJoinAgain,
		toggleChat,
		handleMuteParticipant,
		handleKickParticipant,
		handleLowerHand,
		handlePromoteToCohost,
		handleApproveLobbyUser,
		handleApproveAllLobbyUsers,
		handleRejectLobbyUser,
		handleNotificationClick,
		toggleFullscreen,
		handleReportProblem,
		handleDeviceChanged,
	};
}
