import { createResource, frappeRequest, toast } from "frappe-ui";
import {
	defineAsyncComponent,
	h,
	onUnmounted,
	type Ref,
	shallowRef,
} from "vue";
import { useSocket } from "../socket";
import audioNotificationManager from "../utils/audioNotifications";
import { getErrorMessage } from "../utils/error";
import { clearGuestSession, saveGuestSession } from "../utils/guestSession";
import { SFUClient } from "../utils/SFUClient";
import { SFUMeetingManager } from "../utils/SFUMeetingManager";
import { useChatStore } from "./useChatStore";
import type { ConnectionState } from "./useConnectionState";
import type { CurrentUser } from "./useCurrentUser";
import type { GridLayout } from "./useGridLayout";
import type { LobbyStore } from "./useLobbyStore";
import type { MediaState } from "./useMediaState";
import type { ParticipantStore } from "./useParticipantStore";

interface WaitingRoomResponse {
	waiting_users: Array<{
		user_id: string;
		full_name?: string;
		user_image?: string;
		is_guest?: boolean;
	}>;
}

export interface SFUScreenShareData {
	participantId?: string;
	consumer?: { id: string };
	startedAt?: number;
	stream?: MediaStream;
}

interface SFUConnectionAPI {
	sfuClient: SFUClient;
	sfuManager: Ref<SFUMeetingManager | null>;
	joinMeetingRoom: () => Promise<void>;
	handleGuestJoinResult: (
		joinResult: Record<string, unknown>,
		guestName: string,
	) => Promise<void>;
	setupFrappeRealtimeEventListeners: () => void;
	endCall: (options?: {
		explicitLeave?: boolean;
		returnToPreview?: boolean;
	}) => Promise<void>;
	fetchExistingWaitingRoomUsers: () => Promise<void>;
}

export function useSFUConnection(deps: {
	connectionState: ConnectionState;
	currentUser: CurrentUser;
	mediaState: MediaState;
	participantStore: ParticipantStore;
	lobbyStore: LobbyStore;
	gridLayout: GridLayout;
	meetingId: string;
	notifiedLobbyUsers: Ref<Set<string>>;
	onHostMutedYou: () => void;
	onHostKickedYou: () => void;
	onScreenShareStarted: (data: SFUScreenShareData) => void;
	onScreenShareStopped: (data: SFUScreenShareData) => void;
	onActiveSpeakerChanged: (participantIds: string[]) => void;
	onCallEnded: () => void;
	onSessionExpired?: () => void;
}): SFUConnectionAPI {
	const {
		connectionState,
		currentUser,
		mediaState,
		participantStore,
		lobbyStore,
		meetingId,
		notifiedLobbyUsers,
		onHostMutedYou,
		onHostKickedYou,
		onScreenShareStarted,
		onScreenShareStopped,
		onActiveSpeakerChanged,
		onCallEnded,
		onSessionExpired,
	} = deps;
	const socket = useSocket();

	const chatStore = useChatStore();

	const sfuClient = new SFUClient();
	const sfuManager = shallowRef<SFUMeetingManager | null>(null);

	const realtimeListenersSetup = shallowRef(false);
	const joiningInProgress = shallowRef(false);
	const approvedJoinInProgress = shallowRef(false);
	let networkStatusSocket: typeof sfuClient.socket = null;
	let browserOffline = typeof navigator !== "undefined" && !navigator.onLine;
	let socketDisconnected = false;
	let transportDisconnected = false;

	const updateNetworkStatus = () => {
		connectionState.isNetworkDisconnected = connectionState.isSetupComplete &&
			(browserOffline || socketDisconnected || transportDisconnected);
	};

	const handleSfuDisconnect = () => {
		socketDisconnected = true;
		updateNetworkStatus();
	};
	const handleSfuConnect = () => {
		socketDisconnected = false;
		updateNetworkStatus();
	};
	const handleTransportNetworkChange = (disconnected: boolean) => {
		transportDisconnected = disconnected;
		updateNetworkStatus();
	};
	let hiddenAt: number | null = null;
	const handleBrowserOffline = () => {
		browserOffline = true;
		updateNetworkStatus();
		sfuManager.value?.connectionManager.handleBrowserOffline();
	};
	const handleBrowserOnline = () => {
		browserOffline = false;
		updateNetworkStatus();
		if (connectionState.isSetupComplete) {
			void sfuManager.value?.connectionManager.verifySessionAfterNetworkRecovery();
		}
	};
	const handleVisibilityChange = () => {
		if (typeof document === "undefined") return;
		if (document.visibilityState === "hidden") {
			hiddenAt = Date.now();
			return;
		}
		if (document.visibilityState === "visible") {
			const wasHiddenLong =
				hiddenAt !== null && Date.now() - hiddenAt >= 30_000;
			hiddenAt = null;
			if (!connectionState.isSetupComplete) return;
			const browserOnline =
				typeof navigator === "undefined" || navigator.onLine;
			if (!browserOnline) {
				sfuManager.value?.connectionManager.handleBrowserOffline();
				return;
			}
			if (
				wasHiddenLong ||
				sfuManager.value?.connectionManager.hasPendingDisconnect() ||
				!sfuClient.isConnected()
			) {
				void sfuManager.value?.connectionManager.verifySessionAfterNetworkRecovery();
			}
		}
	};
	const attachNetworkStatusListeners = () => {
		const socket = sfuClient.socket;
		if (!socket || socket === networkStatusSocket) return;
		networkStatusSocket?.off("disconnect", handleSfuDisconnect);
		networkStatusSocket?.off("connect", handleSfuConnect);
		networkStatusSocket?.off("connect_error", handleSfuDisconnect);
		networkStatusSocket = socket;
		socket.on("disconnect", handleSfuDisconnect);
		socket.on("connect", handleSfuConnect);
		socket.on("connect_error", handleSfuDisconnect);
	};

	if (typeof window !== "undefined") {
		window.addEventListener("offline", handleBrowserOffline);
		window.addEventListener("online", handleBrowserOnline);
	}
	if (typeof document !== "undefined") {
		document.addEventListener("visibilitychange", handleVisibilityChange);
	}
	onUnmounted(() => {
		if (typeof window !== "undefined") {
			window.removeEventListener("offline", handleBrowserOffline);
			window.removeEventListener("online", handleBrowserOnline);
		}
		if (typeof document !== "undefined") {
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		}
		networkStatusSocket?.off("disconnect", handleSfuDisconnect);
		networkStatusSocket?.off("connect", handleSfuConnect);
		networkStatusSocket?.off("connect_error", handleSfuDisconnect);
		networkStatusSocket = null;
	});

	const joinMeetingAPI = createResource({
		url: "meet.api.meeting.join_meeting",
		method: "POST",
		makeParams: () => ({ meeting_id: meetingId }),
	});

	const activeSpeakerTimeout = shallowRef<ReturnType<typeof setTimeout> | null>(
		null,
	);
	let stabilityCheckTimeout: ReturnType<typeof setTimeout> | null = null;

	const handleParticipantJoined = (participant: Record<string, unknown>) => {
		const participantName = participant?.user_name || participant?.user_id;
		const participantId = participant.participantId || participant?.user_id;
		const currentUserId = currentUser.currentUser.value?.user_id;

		if (
			!participantId ||
			participantId === currentUserId ||
			participant?.user_id === currentUserId
		) {
			return;
		}

		participantStore.addParticipant(participant);

		audioNotificationManager.playJoinNotification(
			participant.participantId as string,
		);

		if (sfuManager.value?.initialSyncInProgress) {
			return;
		}

		const LucideUserIcon = defineAsyncComponent(
			() => import("~icons/lucide/user"),
		);

		toast.create({
			message: `${participantName} đã tham gia cuộc họp`,
			icon: participant.avatar
				? h("img", {
						src: participant.avatar as string,
						class: "rounded-full",
					})
				: h(LucideUserIcon, {
						class: "text-white",
					}),
			duration: 3,
		});
	};

	const handleParticipantLeft = ({
		participantId,
	}: {
		participantId: string;
	}) => {
		const participant = participantStore.participants[participantId] as
			| Record<string, unknown>
			| undefined;
		const participantName = participant?.user_name || participantId;

		participantStore.removeParticipant(participantId);

		if (participantId === currentUser.currentUser.value?.user_id) {
			return;
		}

		const LucideUserIcon = defineAsyncComponent(
			() => import("~icons/lucide/user"),
		);

		toast.create({
			message: `${participantName} đã rời cuộc họp`,
			icon: participant?.avatar
				? h("img", {
						src: participant.avatar as string,
						class: "rounded-full",
					})
				: h(LucideUserIcon, {
						class: "text-white",
					}),
			duration: 3,
		});
	};

	const handleParticipantUpdated = (
		participantId: string,
		_participant: Record<string, unknown>,
		updates: Record<string, unknown>,
	) => {
		if (participantId) {
			participantStore.updateParticipant(participantId, updates || {});
		}
	};

	const createSFUEventHandlers = () => {
		return {
			onParticipantJoined: handleParticipantJoined,
			onParticipantLeft: handleParticipantLeft,
			onParticipantUpdated: handleParticipantUpdated,
			onNetworkConnectionChange: handleTransportNetworkChange,
			onScreenShareStarted: onScreenShareStarted,
			onScreenShareStopped: onScreenShareStopped,
			onActiveSpeakerChanged: (participantIds: string[]) => {
				if (activeSpeakerTimeout.value) {
					clearTimeout(activeSpeakerTimeout.value);
					activeSpeakerTimeout.value = null;
				}
				if (stabilityCheckTimeout) {
					clearTimeout(stabilityCheckTimeout);
					stabilityCheckTimeout = null;
				}

				onActiveSpeakerChanged(participantIds);

				const STABLE_THRESHOLD_MS = 1000;
				const DEMOTE_THRESHOLD_MS = 3000;

				const checkStability = () => {
					const now = Date.now();
					const currentSet = new Set(participantStore.activeSpeakerIds);
					const startTimes = {
						...participantStore.speakerStartTimes,
					} as Record<string, number>;
					const currentStable = new Set(
						participantStore.stableSpeakerIds || [],
					);

					let hasPendingCandidates = false;

					for (const id of Object.keys(startTimes)) {
						if (!currentSet.has(id)) {
							if (startTimes[id] > 0) {
								startTimes[id] = -now;
							} else if (now - Math.abs(startTimes[id]) > DEMOTE_THRESHOLD_MS) {
								delete startTimes[id];
								currentStable.delete(id);
							}
						} else if (startTimes[id] < 0) {
							startTimes[id] = now;
						}
					}

					for (const id of currentSet) {
						if (startTimes[id] === undefined) {
							startTimes[id] = now;
						}
					}

					for (const id of currentSet) {
						const startTime = startTimes[id];
						if (startTime > 0) {
							if (now - startTime >= STABLE_THRESHOLD_MS) {
								currentStable.add(id);
							} else {
								hasPendingCandidates = true;
							}
						}
					}

					participantStore.speakerStartTimes = startTimes;
					participantStore.stableSpeakerIds = Array.from(currentStable);

					if (hasPendingCandidates) {
						if (stabilityCheckTimeout) clearTimeout(stabilityCheckTimeout);
						stabilityCheckTimeout = setTimeout(checkStability, 200);
					} else {
						stabilityCheckTimeout = null;
					}
				};

				checkStability();

				if (participantIds.length > 0) {
					activeSpeakerTimeout.value = setTimeout(() => {
						participantStore.activeSpeakerIds = [];
						activeSpeakerTimeout.value = null;
					}, 1000);
				}
			},
			onHostMutedYou: onHostMutedYou,
			onHostKickedYou: (_data: unknown) => {
				toast.error("Chủ phòng đã xóa bạn khỏi cuộc họp");
				onHostKickedYou();
			},
			onSocketReconnected: async () => {
				const manager = sfuManager.value;
				if (!manager || !mediaState.localStream) return;
				const videoTracks = mediaState.processedStream
					? mediaState.processedStream.getVideoTracks()
					: mediaState.localStream.getVideoTracks();
				const audioTracks = mediaState.localStream.getAudioTracks();
				const streamToPublish = new MediaStream([
					...videoTracks,
					...audioTracks,
				]);
				try {
					await manager.publishMedia(streamToPublish, {
						publishVideo: mediaState.isCameraOn,
						publishAudio: mediaState.isMicOn,
					});
				} catch (error) {
					console.warn(
						"Failed to republish media after socket reconnect:",
						(error as Error).message,
					);
				}
			},
			onSessionExpired: (reason?: string) => {
				toast.error(
					reason ||
						"Phiên kết nối cuộc họp đã hết hạn do mất mạng quá 30 giây. Bạn đã rời khỏi phòng họp.",
				);
				void endCall({ explicitLeave: false, returnToPreview: true });
			},
		};
	};

	const setupSFUConnection = async (
		guestName: string | null = null,
		isHost = false,
		isCohost = false,
	) => {
		if (connectionState.isSetupComplete) {
			connectionState.isInPreview = false;
			connectionState.isConnecting = false;
			return;
		}

		try {
			const manager = new SFUMeetingManager(sfuClient);
			manager.initialize({
				meetingId,
				currentUser: currentUser.currentUser.value,
				eventHandlers: createSFUEventHandlers(),
			});
			sfuManager.value = manager;

			if (!guestName) {
				setupFrappeRealtimeEventListeners();
			}

			await manager.connect(connectionState.guestAuthToken);
			attachNetworkStatusListeners();
			connectionState.codecStrategy = sfuClient.getCodecStrategy() || "svc";

			let userData: Record<string, unknown>;
			if (guestName) {
				userData = {
					name: guestName,
					userId: connectionState.guestId || "",
					avatar: null,
					is_guest: true,
					isHost: Boolean(isHost || connectionState.isHost),
				};
			} else {
				userData = {
					name:
						currentUser.currentUser.value?.full_name ||
						currentUser.currentUser.value?.name ||
						"You",
					userId: currentUser.currentUser.value?.user_id || "",
					avatar: currentUser.currentUser.value?.avatar || "",
					is_guest: false,
					isHost: Boolean(isHost || connectionState.isHost),
				};
			}

			await manager.joinRoom(userData, {
				audio_enabled: mediaState.isMicOn,
				video_enabled: mediaState.isCameraOn,
			});

			await manager.initializeDevice();
			await manager.createReceiveTransport();

			if (mediaState.localStream) {
				try {
					const videoTracks = mediaState.processedStream
						? mediaState.processedStream.getVideoTracks()
						: mediaState.localStream.getVideoTracks();

					const audioTracks = mediaState.localStream.getAudioTracks();

					const streamToPublish = new MediaStream([
						...videoTracks,
						...audioTracks,
					]);

					await manager.publishMedia(streamToPublish, {
						publishVideo: mediaState.isCameraOn,
						publishAudio: mediaState.isMicOn,
					});
				} catch (error) {
					console.warn(
						"Media publishing failed, continuing without media:",
						(error as Error).message,
					);
				}
			}

			await manager.setupExistingParticipants();

			connectionState.isSetupComplete = true;
			socketDisconnected = !sfuClient.isConnected();
			updateNetworkStatus();
			if (browserOffline || (typeof navigator !== "undefined" && !navigator.onLine)) {
				browserOffline = true;
				updateNetworkStatus();
				manager.connectionManager.handleBrowserOffline();
			}

			if (isHost || isCohost || connectionState.isHost) {
				fetchExistingWaitingRoomUsers();
			}
		} catch (error) {
			console.error("SFU setup failed:", error);
			throw error;
		}
	};

	const fetchExistingWaitingRoomUsers = async () => {
		try {
			const guestId = connectionState.guestId || sessionStorage.getItem("guest_id");
			const params: Record<string, unknown> = { meeting_id: meetingId };
			if (guestId) {
				params.guest_id = guestId;
			}
			const result = (await frappeRequest({
				url: "meet.api.meeting.get_waiting_room",
				params,
			})) as WaitingRoomResponse;

			if (result?.waiting_users) {
				const transformedUsers = result.waiting_users.map((user) => ({
					userId: user.user_id,
					name: user.full_name || user.user_id,
					avatar: user.user_image as string,
					isGuest: user.is_guest || false,
				}));

				lobbyStore.setLobbyUsers(transformedUsers);

				if (notifiedLobbyUsers.value) {
					for (const user of transformedUsers) {
						notifiedLobbyUsers.value.add(user.userId);
					}
				}
			}
		} catch (error) {
			console.error("Failed to fetch waiting room users:", error);
		}
	};

	const setupGuestApprovalListener = (guestName: string) => {
		const guestId = sessionStorage.getItem("guest_id");
		if (!guestId) {
			console.error("No guest_id found for realtime listener");
			return;
		}

		if (!socket) {
			console.error("Socket not available for guest approval listener");
			return;
		}

		let joiningApprovedGuest = false;

		const connectIfApproved = async () => {
			if (joiningApprovedGuest) return;

			try {
				const response = (await frappeRequest({
					url: "meet.api.meeting.get_approved_guest_connection_details",
					params: { meeting_id: meetingId, guest_id: guestId },
				})) as Record<string, unknown>;

				if (response.status === "rejected") {
					stopGuestApprovalListener();
					clearGuestSession(meetingId);
					lobbyStore.isWaitingForApproval = false;
					lobbyStore.isJoinRequestRejected = true;
					toast.error("Chủ phòng đã từ chối yêu cầu tham gia của bạn");
					return;
				}

				if (response.status !== "joined" || !response.auth_token) return;
				if (joiningApprovedGuest) return;
				joiningApprovedGuest = true;
				stopGuestApprovalListener();
				lobbyStore.isWaitingForApproval = false;
				connectionState.isConnecting = true;
				chatStore.hostOnlyChat = !!response.host_only_chat;
				connectionState.guestAuthToken = response.auth_token as string;
				connectionState.guestSfuUrl = (response.sfu_url as string) || null;
				connectionState.guestSfuPort = (response.sfu_port as string) || null;

				const resolvedGuestName =
					guestName || sessionStorage.getItem("guest_name") || "Guest";
				await setupSFUConnection(resolvedGuestName);
				connectionState.isInPreview = false;
				connectionState.isConnecting = false;
			} catch (error) {
				console.error("Error checking guest approval:", error);
				connectionState.connectionError = getErrorMessage(error);
				connectionState.isConnecting = false;
			}
		};

		socket.on("meet:guest_join_approved", handleGuestApproved);
		socket.on("meet:guest_join_rejected", handleGuestRejected);
		socket.emit("guest_subscribe", guestId, (result: { joined?: boolean }) => {
			if (result?.joined) void connectIfApproved();
		});

		function handleGuestApproved(data: Record<string, unknown>) {
			if (data.guest_id !== guestId || data.meeting_id !== meetingId) {
				return;
			}
			void connectIfApproved();
		}

		function handleGuestRejected(data: Record<string, unknown>) {
			if (
				(data as Record<string, unknown>).guest_id !== guestId ||
				(data as Record<string, unknown>).meeting_id !== meetingId
			) {
				return;
			}

			stopGuestApprovalListener();
			clearGuestSession(meetingId);

			lobbyStore.isJoinRequestRejected = true;
			lobbyStore.isWaitingForApproval = false;

			toast.error("Chủ phòng đã từ chối yêu cầu tham gia của bạn");
		}
	};

	const stopGuestApprovalListener = () => {
		if (!socket) return;

		const guestId = sessionStorage.getItem("guest_id");

		if (guestId) {
			socket.emit("guest_unsubscribe", guestId);
		}

		socket.off("meet:guest_join_approved");
		socket.off("meet:guest_join_rejected");
	};

	const handleMeetingJoinRequest = (data: Record<string, unknown>) => {
		if (data.meeting === meetingId) {
			if (!data.user) {
				return;
			}

			const userData = {
				userId: data.user as string,
				name: (data.user_name || data.user) as string,
				avatar: data.user_image as string,
				requested_at: new Date().toISOString(),
			};

			lobbyStore.addLobbyUser(userData);

			audioNotificationManager.playJoinRequestNotification();
		}
	};

	const handleMeetingJoinApproved = async (data: Record<string, unknown>) => {
		const currentUserId = currentUser.currentUser.value?.user_id;

		if (
			data.meeting === meetingId &&
			data.user === currentUserId &&
			!approvedJoinInProgress.value
		) {
			approvedJoinInProgress.value = true;
			lobbyStore.isWaitingForApproval = false;

			try {
				const sfuResult = await frappeRequest({
					url: "meet.api.meeting.get_sfu_connection_details",
					params: {
						meeting_id: meetingId,
					},
				});

				if (sfuResult) {
					await setupSFUConnection(
						null,
						(sfuResult as Record<string, unknown>).is_host as boolean,
						(sfuResult as Record<string, unknown>).is_cohost as boolean,
					);
					connectionState.isInPreview = false;
				} else {
					console.error("Failed to get SFU connection:", sfuResult);
					lobbyStore.isJoinRequestRejected = true;
					toast.error("Không thể tham gia cuộc họp sau khi được duyệt");
				}
			} catch (error) {
				console.error("Error after approval:", error);
				connectionState.connectionError = getErrorMessage(error);
				toast.error("Không thể tham gia cuộc họp sau khi được duyệt");
			} finally {
				approvedJoinInProgress.value = false;
			}
		}
	};

	const handleMeetingJoinRejected = (data: Record<string, unknown>) => {
		const currentUserId = currentUser.currentUser.value?.user_id;

		if (data.meeting === meetingId && data.user === currentUserId) {
			lobbyStore.isJoinRequestRejected = true;
			lobbyStore.isWaitingForApproval = false;

			toast.error("Chủ phòng đã từ chối yêu cầu tham gia của bạn");
		}
	};

	const handleMeetingUserApproved = (data: Record<string, unknown>) => {
		if (data.meeting === meetingId) {
			lobbyStore.removeLobbyUser(data.user as string);
		}
	};

	const handleMeetingUserRejected = (data: Record<string, unknown>) => {
		if (data.meeting === meetingId) {
			lobbyStore.removeLobbyUser(data.user as string);
		}
	};

	const handleMeetingJoinCancelled = (data: Record<string, unknown>) => {
		if (data.meeting === meetingId && data.user) {
			lobbyStore.removeLobbyUser(data.user as string);
		}
	};

	const handleMeetingWaitingRoomUpdated = (data: Record<string, unknown>) => {
		if (data.meeting !== meetingId) return;

		const action = data.action as string | undefined;
		const userId = (data.user_id || data.user) as string | undefined;
		if (
			userId &&
			(action === "cancelled" || action === "approved" || action === "rejected")
		) {
			lobbyStore.removeLobbyUser(userId);
			return;
		}
		if (action === "approved_all") {
			lobbyStore.setLobbyUsers([]);
			return;
		}

		if (connectionState.isHost || (lobbyStore.lobbyUsers?.length || 0) > 0) {
			void fetchExistingWaitingRoomUsers();
		}
	};

	const syncSignedInJoinStatus = async () => {
		try {
			const result = (await frappeRequest({
				url: "meet.api.meeting.get_join_status",
				params: { meeting_id: meetingId },
			})) as Record<string, unknown>;

			if (result.status === "joined") {
				await handleMeetingJoinApproved({
					meeting: meetingId,
					user: currentUser.currentUser.value?.user_id,
				});
			} else if (result.status === "rejected") {
				lobbyStore.isWaitingForApproval = false;
				lobbyStore.isJoinRequestRejected = true;
				toast.error("Chủ phòng đã từ chối yêu cầu tham gia của bạn");
			}
		} catch (error) {
			console.error("Failed to sync meeting join status:", error);
		}
	};

	const setupFrappeRealtimeEventListeners = () => {
		if (realtimeListenersSetup.value) {
			return;
		}

		if (!socket) {
			console.warn("Socket not available for realtime events");
			return;
		}

		socket.on("meeting_join_request", handleMeetingJoinRequest);
		socket.on("meeting_join_approved", handleMeetingJoinApproved);
		socket.on("meeting_join_rejected", handleMeetingJoinRejected);
		socket.on("meeting_user_approved", handleMeetingUserApproved);
		socket.on("meeting_user_rejected", handleMeetingUserRejected);
		socket.on("meeting_join_cancelled", handleMeetingJoinCancelled);
		socket.on("meeting_waiting_room_updated", handleMeetingWaitingRoomUpdated);

		const guestId =
			connectionState.guestId || sessionStorage.getItem("guest_id");
		socket.emit(
			"meeting_subscribe",
			{ meeting_id: meetingId, guest_id: guestId || undefined },
			(result: { joined?: boolean; is_host?: boolean }) => {
				if (result?.joined && result.is_host) {
					void fetchExistingWaitingRoomUsers();
				}
				if (result?.joined && !guestId && lobbyStore.isWaitingForApproval) {
					void syncSignedInJoinStatus();
				}
			},
		);
		if (guestId) {
			socket.emit("guest_subscribe", guestId);
		}

		realtimeListenersSetup.value = true;
	};

	const removeFrappeRealtimeEventListeners = () => {
		if (!socket) return;

		const guestId = connectionState.guestId || sessionStorage.getItem("guest_id");
		socket.emit("meeting_unsubscribe", {
			meeting_id: meetingId,
			guest_id: guestId || undefined,
		});
		if (guestId) {
			socket.emit("guest_unsubscribe", guestId);
		}

		socket.off("meeting_join_request", handleMeetingJoinRequest);
		socket.off("meeting_join_approved", handleMeetingJoinApproved);
		socket.off("meeting_join_rejected", handleMeetingJoinRejected);
		socket.off("meeting_user_approved", handleMeetingUserApproved);
		socket.off("meeting_user_rejected", handleMeetingUserRejected);
		socket.off("meeting_join_cancelled", handleMeetingJoinCancelled);
		socket.off("meeting_waiting_room_updated", handleMeetingWaitingRoomUpdated);
	};

	const handleGuestJoinResult = async (
		joinResult: Record<string, unknown>,
		guestName: string,
	) => {
		if (!guestName || !joinResult?.guest_id) {
			connectionState.connectionError =
				"Guest session not found. Please try joining again.";
			return;
		}

		try {
			connectionState.connectionError = null;

			saveGuestSession(
				meetingId,
				joinResult.guest_id as string,
				guestName,
				joinResult.status as string,
			);

			connectionState.guestId = joinResult.guest_id as string;
			connectionState.guestAuthToken =
				(joinResult.auth_token as string) || null;
			connectionState.guestSfuUrl = (joinResult.sfu_url as string) || null;
			connectionState.guestSfuPort = (joinResult.sfu_port as string) || null;

			if (joinResult.host_only_chat !== undefined) {
				chatStore.hostOnlyChat = !!joinResult.host_only_chat;
			}

			const isHostUser = Boolean(joinResult.is_host);
			connectionState.isHost = isHostUser;

			if (joinResult.status === "waiting_for_approval") {
				lobbyStore.isWaitingForApproval = true;
				connectionState.isInPreview = false;
				connectionState.isConnecting = false;
				connectionState.guestAuthToken = null;
				setupGuestApprovalListener(guestName);
				return;
			}

			connectionState.isConnecting = true;
			await setupSFUConnection(guestName, isHostUser, false);
			setupFrappeRealtimeEventListeners();
			connectionState.isInPreview = false;
			connectionState.isConnecting = false;
		} catch (error) {
			console.error("Failed to complete guest join:", error);
			connectionState.connectionError = getErrorMessage(error);
			connectionState.isConnecting = false;
		}
	};

	const joinMeetingRoom = async () => {
		if (joiningInProgress.value) {
			return;
		}

		try {
			joiningInProgress.value = true;
			connectionState.isConnecting = true;
			connectionState.connectionError = null;

			connectionState.guestAuthToken = null;
			connectionState.guestSfuUrl = null;
			connectionState.guestSfuPort = null;

			const response = await joinMeetingAPI.fetch();
			const joinResult = response as Record<string, unknown>;

			if (joinResult.status === "waiting_for_approval") {
				lobbyStore.isWaitingForApproval = true;
				connectionState.isInPreview = false;
				connectionState.isConnecting = false;
				setupFrappeRealtimeEventListeners();
				return;
			}

			const isHostUser = Boolean(joinResult?.is_host);
			connectionState.isHost = isHostUser;

			await setupSFUConnection(
				null,
				isHostUser,
				(joinResult?.is_cohost || false) as boolean,
			);

			if (joinResult?.host_only_chat !== undefined) {
				chatStore.hostOnlyChat = !!joinResult.host_only_chat;
			}

			setupFrappeRealtimeEventListeners();
			connectionState.isInPreview = false;
			connectionState.isConnecting = false;
		} catch (error) {
			console.error("Failed to join meeting:", error);
			connectionState.connectionError = getErrorMessage(error);
			connectionState.isConnecting = false;
		} finally {
			joiningInProgress.value = false;
		}
	};

	const resetSessionStateForExit = (returnToPreview: boolean) => {
		socketDisconnected = false;
		transportDisconnected = false;
		browserOffline = false;
		clearGuestSession(meetingId);
		participantStore.$reset();
		connectionState.isSetupComplete = false;
		connectionState.isConnecting = false;
		connectionState.connectionError = null;
		updateNetworkStatus();

		for (const stream of Object.values(mediaState.screenShareStreams || {})) {
			for (const track of stream.getTracks()) {
				track.stop();
			}
		}
		mediaState.activeScreenShareConsumers = [];
		mediaState.screenShareStreams = {};
		if (mediaState.screenShareStream) {
			for (const track of mediaState.screenShareStream.getTracks()) {
				track.stop();
			}
			mediaState.screenShareStream = null;
		}
		mediaState.isScreenSharing = false;

		if (returnToPreview) {
			lobbyStore.$reset();
			connectionState.guestId = null;
			connectionState.guestAuthToken = null;
			connectionState.guestSfuUrl = null;
			connectionState.guestSfuPort = null;
			connectionState.guestSessionToken = null;
			connectionState.isHost = false;
			connectionState.isInPreview = true;
			removeFrappeRealtimeEventListeners();
			realtimeListenersSetup.value = false;
			if (onSessionExpired) {
				onSessionExpired();
				return;
			}
		}

		onCallEnded();
	};

	const endCall = async (
		options: { explicitLeave?: boolean; returnToPreview?: boolean } = {},
	) => {
		const returnToPreview = Boolean(options.returnToPreview);
		const manager = sfuManager.value;
		sfuManager.value = null;

		try {
			stopGuestApprovalListener();

			if (activeSpeakerTimeout.value) {
				clearTimeout(activeSpeakerTimeout.value);
				activeSpeakerTimeout.value = null;
			}
			if (stabilityCheckTimeout) {
				clearTimeout(stabilityCheckTimeout);
				stabilityCheckTimeout = null;
			}

			audioNotificationManager.playLeaveNotification(true);

			if (returnToPreview) {
				resetSessionStateForExit(true);
				if (manager) {
					await manager.cleanup({
						explicitLeave: options.explicitLeave ?? false,
					});
				}
				return;
			}

			if (manager) {
				await manager.cleanup({
					explicitLeave: options.explicitLeave ?? true,
				});
			}

			resetSessionStateForExit(false);
		} catch (error) {
			console.error("Error ending call:", error);
			if (!returnToPreview) {
				resetSessionStateForExit(false);
			}
		}
	};

	const getCsrfToken = () => {
		if (typeof window === "undefined") return "";
		const token = (window as Window & { csrf_token?: string }).csrf_token;
		if (token && token !== "{{ csrf_token }}") return token;
		const match = document.cookie.match(/(?:^|; )csrf_token=([^;]*)/);
		return match ? decodeURIComponent(match[1]) : "";
	};

	const cancelPendingJoinRequest = () => {
		// Cancel any pending join request when leaving the page (implicit leave)
		if (!lobbyStore.isWaitingForApproval) return;
		const guestId =
			connectionState.guestId || sessionStorage.getItem("guest_id");
		const params: Record<string, string> = { meeting_id: meetingId };
		if (guestId) params.guest_id = guestId;
		const csrf = getCsrfToken();
		if (csrf) params.csrf_token = csrf;

		const url = `/api/method/meet.api.meeting.cancel_join_request`;
		const body = new URLSearchParams(params);
		const headers: Record<string, string> = {
			"Content-Type": "application/x-www-form-urlencoded",
		};
		if (csrf) headers["X-Frappe-CSRF-Token"] = csrf;

		if (typeof fetch !== "undefined") {
			void fetch(url, {
				method: "POST",
				body: new Blob([body.toString()], {
					type: "application/x-www-form-urlencoded",
				}),
				credentials: "include",
				keepalive: true,
				headers,
			}).catch(() => {});
			return;
		}

		if (typeof navigator !== "undefined" && navigator.sendBeacon) {
			navigator.sendBeacon(
				url,
				new Blob([body.toString()], {
					type: "application/x-www-form-urlencoded",
				}),
			);
		} else {
			frappeRequest({ url: `meet.api.meeting.cancel_join_request`, params }).catch(
				() => {},
			);
		}
	};

	const leaveSfuOnUnload = () => {
		cancelPendingJoinRequest();
		if (sfuClient.isConnected()) {
			sfuClient.sendLeaveBeacon();
			sfuClient.emitLeaveRoom();
			sfuClient.disconnect();
		}
	};

	const handlePageHide = () => {
		leaveSfuOnUnload();
	};

	const handleBeforeUnload = () => {
		leaveSfuOnUnload();
	};

	if (typeof window !== "undefined") {
		window.addEventListener("pagehide", handlePageHide);
		window.addEventListener("beforeunload", handleBeforeUnload);
	}

	onUnmounted(async () => {
		if (typeof window !== "undefined") {
			window.removeEventListener("pagehide", handlePageHide);
			window.removeEventListener("beforeunload", handleBeforeUnload);
		}

		if (activeSpeakerTimeout.value) {
			clearTimeout(activeSpeakerTimeout.value);
			activeSpeakerTimeout.value = null;
		}
		if (stabilityCheckTimeout) {
			clearTimeout(stabilityCheckTimeout);
			stabilityCheckTimeout = null;
		}

		// Cancel any still-pending join request (e.g. user navigated away without
		// clicking the "Leave waiting room" button)
		cancelPendingJoinRequest();

		stopGuestApprovalListener();
		removeFrappeRealtimeEventListeners();

		if (sfuManager.value) {
			await sfuManager.value.cleanup({ explicitLeave: true });
		}
		sfuManager.value = null;

		realtimeListenersSetup.value = false;
	});

	return {
		sfuClient,
		sfuManager,
		joinMeetingRoom,
		handleGuestJoinResult,
		setupFrappeRealtimeEventListeners,
		endCall,
		fetchExistingWaitingRoomUsers,
	};
}
