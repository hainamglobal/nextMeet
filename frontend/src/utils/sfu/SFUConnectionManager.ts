/**
 * SFU Connection Manager
 * Handles SFU connection lifecycle, room joining, and participant sync
 */

import type { ConsumerEntry } from "../media/ConsumerManager";
import type {
	ParticipantData,
	ParticipantManager,
} from "../media/ParticipantManager";
import type { TransportManager } from "../media/TransportManager";
import type { VideoElementManager } from "../media/VideoElementManager";
import type { SFUClient } from "../SFUClient";
import type { SFUMediaManager } from "./SFUMediaManager";
import type { SFURecoveryManager } from "./SFURecoveryManager";

interface SFUProducerEvent {
	producerId: string;
	participantId: string;
	isScreen?: boolean;
}

interface SFUProducerClosedEvent {
	participantId?: string;
	producerId?: string;
	isScreen?: boolean;
}

interface SFUMediaControlEvent {
	participantId: string;
	action?: string | { type: string; enabled: boolean };
}

interface SFUHostControlEvent {
	action: string;
	targetParticipantId: string;
	hostId?: string;
}

export interface SFUEventHandlers {
	onParticipantJoined?: (participant: unknown) => void;
	onParticipantLeft?: (data: {
		participantId: string;
		participant?: unknown;
	}) => void;
	onParticipantUpdated?: (
		participantId: string,
		participant: unknown,
		updates: unknown,
	) => void;
	onScreenShareStarted?: (data: unknown) => void;
	onScreenShareStopped?: (data: unknown) => void;
	onActiveSpeakerChanged?: (participantIds: string[]) => void;
	onHostMutedYou?: () => void;
	onHostKickedYou?: (data: unknown) => void;
	onNetworkConnectionChange?: (disconnected: boolean) => void;
	onSocketReconnected?: () => Promise<void> | void;
	onSessionExpired?: (reason?: string) => void;
}

interface ConnectionManagerOptions {
	sfuClient: SFUClient;
	videoManager: VideoElementManager;
	participantManager: ParticipantManager;
	transportManager: TransportManager;
	mediaManager: SFUMediaManager;
	recoveryManager: SFURecoveryManager;
}

export class SFUConnectionManager {
	sfuClient: SFUClient;
	videoManager: VideoElementManager;
	participantManager: ParticipantManager;
	transportManager: TransportManager;
	mediaManager: SFUMediaManager;
	recoveryManager: SFURecoveryManager;

	meetingId: string | null = null;
	currentUser: { value: unknown } = { value: null };
	isConnected = false;
	initialSyncInProgress = false;
	bufferedProducerEvents: SFUProducerEvent[] = [];
	eventHandlers: SFUEventHandlers = {};
	private lastJoinUserData: unknown = null;
	private lastJoinMediaState: unknown = null;
	private reconnectInProgress = false;
	private disconnectedAt: number | null = null;
	private lastSocketActivityAt: number | null = null;
	private disconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
	private sessionExpired = false;
	private static readonly PASSIVE_DISCONNECT_GRACE_MS = 30_000;
	private static readonly HEARTBEAT_INTERVAL_MS = 3_000;
	private static readonly NETWORK_PROBE_TIMEOUT_MS = 5_000;
	private readonly onSocketHeartbeat = (): void => {
		this.lastSocketActivityAt = Date.now();
	};
	private readonly onSocketDisconnect = (reason?: string): void => {
		this.markNetworkDisconnected(reason);
	};

	constructor(options: ConnectionManagerOptions) {
		this.sfuClient = options.sfuClient;
		this.videoManager = options.videoManager;
		this.participantManager = options.participantManager;
		this.transportManager = options.transportManager;
		this.mediaManager = options.mediaManager;
		this.recoveryManager = options.recoveryManager;
	}

	initialize(
		meetingId: string,
		currentUser: unknown,
		eventHandlers?: SFUEventHandlers,
	): void {
		this.meetingId = meetingId;
		this.currentUser = this.ensureRef(currentUser);
		this.eventHandlers = eventHandlers || {};
	}

	async connect(authToken: string | null = null): Promise<boolean> {
		if (this.isConnected) {
			return true;
		}

		try {
			await this.sfuClient.connect(this.meetingId ?? "", authToken);
			this.isConnected = true;

			this.transportManager.initialize(this.sfuClient);
			this.recoveryManager.setupTransportEventHandlers((disconnected) => {
				this.eventHandlers.onNetworkConnectionChange?.(disconnected);
			});
			this.setupManagerEventHandlers();
			this.setupSFUEventHandlers();

			return true;
		} catch (error) {
			console.error("Failed to connect to SFU:", error);
			throw error;
		}
	}

	async joinRoom(userData: unknown, mediaState: unknown): Promise<boolean> {
		try {
			this.lastJoinUserData = userData;
			this.lastJoinMediaState = mediaState;
			await this.sfuClient.joinRoom(this.meetingId ?? "", userData, mediaState);
			console.log("Successfully joined room:", this.meetingId);
			return true;
		} catch (error) {
			console.error("Failed to join room:", error);
			throw error;
		}
	}

	async initializeDevice(): Promise<boolean> {
		try {
			await this.transportManager.initializeDevice();
			return true;
		} catch (error) {
			console.error("Failed to initialize MediaSoup device:", error);
			throw error;
		}
	}

	async createReceiveTransport(): Promise<boolean> {
		try {
			await this.transportManager.createReceiveTransport();
			return true;
		} catch (error) {
			console.warn("Failed to create receive transport:", error);
			return false;
		}
	}

	async setupExistingParticipants(): Promise<void> {
		try {
			this.initialSyncInProgress = true;
			await this.syncParticipantsFromServer();

			await this.requestExistingProducers();
			await this.flushBufferedProducers();

			this.initialSyncInProgress = false;
		} catch (error) {
			console.error("Error in setupExistingParticipants:", error);
			this.initialSyncInProgress = false;
			throw error;
		}
	}

	private async syncParticipantsFromServer(
		participantsOverride?: unknown[],
	): Promise<void> {
		const participants =
			participantsOverride ?? (await this.sfuClient.getRoomParticipants());
		const currentUserId = this.getCurrentUserId();
		const normalized = (participants || [])
			.map((p: Record<string, unknown>) => {
				const info = (p.info || {}) as Record<string, unknown>;
				return {
					participantId: (p.user_id ?? p.id) as string,
					user_id: (p.user_id ?? p.id) as string,
					user_name: (info.name ??
						info.user_name ??
						p.user_id ??
						"") as string,
					avatar: (info.avatar ?? null) as string | null,
					audio_enabled:
						typeof info.audio_enabled === "boolean"
							? info.audio_enabled
							: false,
					video_enabled:
						typeof info.video_enabled === "boolean"
							? info.video_enabled
							: false,
					is_guest: (info.is_guest as boolean) || false,
				};
			})
			.filter((p) => p.user_id !== currentUserId);

		// syncParticipants removes local entries missing from the authoritative
		// server snapshot, which clears stale tiles after a socket reconnect.
		this.participantManager.syncParticipants(normalized);
	}

	async requestExistingProducers(): Promise<unknown[] | null> {
		try {
			const existingProducers = await this.sfuClient.getExistingProducers();

			if (existingProducers?.length) {
				console.log(
					`Found ${existingProducers.length} existing producers:`,
					existingProducers.map((p: unknown) => {
						const producer = p as Record<string, unknown>;
						return {
							id: producer.id,
							participantId:
								producer.participantId || producer.user_id || producer.userId,
							kind: producer.kind,
							isScreen: !!producer.isScreen,
						};
					}),
				);

				for (const producerInfo of existingProducers) {
					const info = producerInfo as Record<string, unknown>;
					const participantId = (info.participantId ??
						info.user_id ??
						info.userId) as string;

					console.log("Subscribing to existing producer:", {
						producerId: info.id,
						participantId,
						kind: info.kind,
						isScreen: !!info.isScreen,
					});
					await this.mediaManager.subscribeToRemoteProducer({
						producerId: info.id as string,
						participantId,
						isScreen: !!info.isScreen,
					});
				}
			} else {
				console.log("No existing producers found");
			}

			return existingProducers;
		} catch (error) {
			console.warn("Failed to request existing producers:", error);
			return null;
		}
	}

	async flushBufferedProducers(): Promise<void> {
		if (!this.bufferedProducerEvents.length) {
			console.log("No buffered producer events to flush");
			return;
		}

		console.log(
			`Flushing ${this.bufferedProducerEvents.length} buffered producer events`,
		);
		const pending = this.bufferedProducerEvents.splice(0);
		for (const event of pending) {
			try {
				if (!event?.producerId || !event.participantId) {
					console.warn("Skipping malformed buffered producer event:", event);
					continue;
				}

				const existingConsumers =
					this.mediaManager.consumerManager.getConsumersByParticipant(
						event.participantId as string,
					);
				const alreadySubscribed = existingConsumers.some((c) => {
					return c.consumer.producerId === event.producerId;
				});

				if (alreadySubscribed) {
					continue;
				}

				await this.mediaManager.subscribeToRemoteProducer({
					producerId: event.producerId as string,
					participantId: event.participantId as string,
					isScreen: !!event.isScreen,
				});
			} catch (error) {
				console.warn("Failed to process buffered producer:", error);
			}
		}
	}

	private setupManagerEventHandlers(): void {
		this.participantManager.setEventHandlers({
			onParticipantAdded: (participant: Record<string, unknown>) => {
				if (this.eventHandlers.onParticipantJoined) {
					this.eventHandlers.onParticipantJoined(participant);
				}
			},
			onParticipantRemoved: (
				participantId: string,
				participant: Record<string, unknown>,
			) => {
				console.log(`Cleaning up participant ${participantId}...`);

				// 1. Remove all consumers for this participant
				const removedConsumers =
					this.mediaManager.consumerManager.cleanupParticipantConsumers(
						participantId,
					);
				console.log(
					`Removed ${removedConsumers.length} consumers for ${participantId}`,
				);

				// 2. Remove processed consumer tracking
				for (const consumer of removedConsumers) {
					this.mediaManager.processedConsumers.delete(consumer.id);
				}

				// 3. Remove video and audio elements
				this.videoManager.removeVideoElement(participantId);
				console.log(`Removed video elements for ${participantId}`);

				// 4. Trigger event handler
				if (this.eventHandlers.onParticipantLeft) {
					this.eventHandlers.onParticipantLeft({
						participantId,
						participant,
					});
				}

				console.log(`Participant ${participantId} cleanup completed`);
			},
			onParticipantUpdated: (
				participantId: string,
				participant: Record<string, unknown>,
				updates: Record<string, unknown>,
			) => {
				if (this.eventHandlers.onParticipantUpdated) {
					this.eventHandlers.onParticipantUpdated(
						participantId,
						participant,
						updates,
					);
				}
			},
		});

		this.mediaManager.consumerManager.setEventHandlers({
			onConsumerAdded: (consumer: ConsumerEntry) => {
				this.mediaManager.handleNewConsumer(consumer);
			},
			onConsumerRemoved: (consumerId: string, consumer: ConsumerEntry) => {
				if (consumer?.isScreen || consumer?.appData?.type === "screen") {
					this.mediaManager.isScreenShareActive = false;
					if (this.eventHandlers.onScreenShareStopped) {
						this.eventHandlers.onScreenShareStopped({
							participantId: consumer.participantId,
							consumerId,
						});
					}
				}
			},
			onConsumerLost: (info) => {
				void this.mediaManager.handleConsumerLost(info);
			},
		});

		this.mediaManager.setEventHandlers({
			onScreenShareStarted: (data: unknown) => {
				if (this.eventHandlers.onScreenShareStarted) {
					this.eventHandlers.onScreenShareStarted(data);
				}
			},
			onScreenShareStopped: (data: unknown) => {
				if (this.eventHandlers.onScreenShareStopped) {
					this.eventHandlers.onScreenShareStopped(data);
				}
			},
		});
	}

	private setupSFUEventHandlers(): void {
		this.lastSocketActivityAt = Date.now();
		this.sfuClient.on("reconnect", () => {
			void this.handleSocketReconnect();
		});
		this.sfuClient.socket?.io?.off?.("ping", this.onSocketHeartbeat);
		this.sfuClient.socket?.io?.on?.("ping", this.onSocketHeartbeat);
		this.sfuClient.socket?.offAny?.(this.onSocketHeartbeat);
		this.sfuClient.socket?.onAny?.(this.onSocketHeartbeat);
		this.sfuClient.socket?.off("disconnect", this.onSocketDisconnect);
		this.sfuClient.socket?.on("disconnect", this.onSocketDisconnect);

		this.sfuClient.on("participant_joined", (data: ParticipantData) => {
			const currentUserId = this.getCurrentUserId();
			const joinedUserId = data.participantId || data.user_id || "";

			if (joinedUserId && joinedUserId !== currentUserId) {
				if (this.participantManager.hasParticipant(joinedUserId)) {
					const staleConsumers =
						this.mediaManager.consumerManager.cleanupParticipantConsumers(
							joinedUserId,
						);
					for (const consumer of staleConsumers) {
						this.mediaManager.processedConsumers.delete(consumer.id);
					}
				}
				this.participantManager.addParticipant(data);
			}
		});

		this.sfuClient.on("participant_left", (data: ParticipantData) => {
			// During initial sync/reconnect, ignore participant_left events.
			// The authoritative server state is being synced via syncParticipantsFromServer.
			// Stale disconnect events from before the reconnect should not remove participants
			// that are actually still in the room.
			if (this.initialSyncInProgress) {
				console.debug(
					"Ignoring participant_left event during sync: %s",
					data.participantId,
				);
				return;
			}

			const d = data as ParticipantData;
			const participantId = d.participantId || d.user_id || "";
			if (participantId) {
				this.participantManager.removeParticipant(participantId);
			}
		});

		this.sfuClient.on("producer_created", async (data: unknown) => {
			const d = data as SFUProducerEvent;
			if (d.participantId === this.getCurrentUserId()) return;

			// Reject producer events for participants not in our current participant list.
			// This prevents stale producer_created events from before disconnection from
			// creating consumers for participants that are no longer in the room.
			if (!this.participantManager.hasParticipant(d.participantId)) {
				console.warn(
					"Ignoring producer_created event for unknown participant: %s",
					d.participantId,
				);
				return;
			}

			if (
				this.initialSyncInProgress ||
				!this.transportManager?.isDeviceLoaded?.()
			) {
				this.bufferedProducerEvents.push(d);
				return;
			}

			await this.mediaManager.subscribeToRemoteProducer({
				producerId: d.producerId,
				participantId: d.participantId,
				isScreen: !!d.isScreen,
			});
		});

		this.sfuClient.on("producer_closed", (data: unknown) => {
			const d = data as SFUProducerClosedEvent;
			const pid = d.participantId;
			const closedProducerId = d.producerId;
			const closedIsScreen = d.isScreen;
			if (pid) {
				const allForPid =
					this.mediaManager.consumerManager.getConsumersByParticipant(pid);
				for (const c of allForPid) {
					const producedMatch =
						(closedProducerId && c.consumer.producerId === closedProducerId) ||
						c.appData?.producerId === closedProducerId;
					const isScreenLike =
						c.isScreen ||
						c.appData?.type === "screen" ||
						c.consumer.appData?.type === "screen";
					const shouldRemove =
						producedMatch || (isScreenLike && closedIsScreen);
					if (shouldRemove) {
						this.mediaManager.consumerManager.removeConsumer(c.id);
						this.mediaManager.processedConsumers.delete(c.id);
					}
				}
			}

			if (this.eventHandlers && d?.isScreen) {
				this.eventHandlers.onScreenShareStopped?.({
					participantId: d.participantId,
				});
			}
		});

		this.sfuClient.on("consumer_closed", (data: unknown) => {
			try {
				const d = data as { consumerId?: string; participantId?: string };
				const consumerId = d.consumerId;
				if (!consumerId) return;
				const removed =
					this.mediaManager.consumerManager.removeConsumer(consumerId);
				if (!removed) {
					const pid = d.participantId;
					if (pid) {
						const allForPid =
							this.mediaManager.consumerManager.getConsumersByParticipant(pid);
						for (const c of allForPid) {
							const maybeScreen =
								c.isScreen ||
								c.appData?.type === "screen" ||
								(c.consumer as { appData?: { type?: string } })?.appData
									?.type === "screen";
							if (maybeScreen) {
								this.mediaManager.consumerManager.removeConsumer(c.id);
							}
						}
					}
				}
			} catch (e: unknown) {
				console.warn("Error handling consumer_closed", (e as Error).message);
			}
		});

		this.sfuClient.on("media_control_update", (data: unknown) => {
			const d = data as SFUMediaControlEvent;
			const updates: Record<string, boolean> = {};
			if (d.action && typeof d.action === "object") {
				const a = d.action;
				if (a.type === "audio" && typeof a.enabled === "boolean") {
					updates.audioEnabled = !!a.enabled;
				}
				if (a.type === "video" && typeof a.enabled === "boolean") {
					updates.videoEnabled = !!a.enabled;
				}
			} else if (typeof d.action === "string") {
				switch (d.action) {
					case "mute":
						updates.audioEnabled = false;
						break;
					case "unmute":
						updates.audioEnabled = true;
						break;
					case "video_off":
						updates.videoEnabled = false;
						break;
					case "video_on":
						updates.videoEnabled = true;
						break;
					default:
						break;
				}
			}

			if (Object.keys(updates).length) {
				this.participantManager.updateMediaState(d.participantId, updates);
			}
		});

		this.sfuClient.on("network_quality_update", (data: unknown) => {
			const d = data as { participantId?: string; quality?: string };
			if (d.participantId && d.quality) {
				this.participantManager.updateParticipant(d.participantId, {
					networkQuality: d.quality,
				});
			}
		});

		this.sfuClient.on("host_control_update", (data: unknown) => {
			const d = data as SFUHostControlEvent;
			const myParticipantId = this.getCurrentUserId();
			const isForMe = d.targetParticipantId === myParticipantId;

			switch (d.action) {
				case "mute_participant":
					if (isForMe) {
						this.eventHandlers.onHostMutedYou?.();
					} else {
						this.participantManager.updateMediaState(d.targetParticipantId, {
							audioEnabled: false,
						});
					}
					break;
				case "kick_participant":
					if (isForMe) {
						this.eventHandlers.onHostKickedYou?.({ hostId: d.hostId });
					}
					break;
				default:
					console.warn("Unknown host control action:", d.action);
			}
		});

		this.sfuClient.on("screen_share_started", (data: unknown) => {
			const d = data as { participantId?: string; stream?: MediaStream };
			console.log("SFU event: screen_share_started (from signaling)", {
				participantId: d.participantId,
				hasDirectStream: !!d.stream,
			});
		});

		this.sfuClient.on("screen_share_stopped", (data: unknown) => {
			const d = data as { participantId?: string };
			console.log("Screen share stopped - resetting sidebar mode flag");
			this.mediaManager.isScreenShareActive = false;

			if (this.eventHandlers.onScreenShareStopped) {
				this.eventHandlers.onScreenShareStopped(data);
			}

			const pid = d.participantId;
			if (pid) {
				const screenConsumers = this.mediaManager.consumerManager
					.getScreenShareConsumers()
					.filter((c) => c.participantId === pid);
				for (const sc of screenConsumers) {
					console.log("Removing screen-share consumer on stop:", {
						consumerId: sc.id,
						participantId: pid,
					});
					this.mediaManager.consumerManager.removeConsumer(sc.id);
					this.mediaManager.processedConsumers.delete(sc.id);
				}
				const allForPid =
					this.mediaManager.consumerManager.getConsumersByParticipant(pid);
				for (const c of allForPid) {
					const maybeScreen =
						c.isScreen ||
						c.appData?.type === "screen" ||
						(c.consumer as { appData?: { type?: string } })?.appData?.type ===
							"screen";
					if (maybeScreen) {
						console.log("(safety) Removing screen-like consumer on stop:", {
							consumerId: c.id,
							participantId: pid,
						});
						this.mediaManager.consumerManager.removeConsumer(c.id);
						this.mediaManager.processedConsumers.delete(c.id);
					}
				}
			}
		});

		this.sfuClient.on("active_speaker", (data: unknown) => {
			const d = data as { participantIds: string[] };
			if (this.eventHandlers.onActiveSpeakerChanged) {
				this.eventHandlers.onActiveSpeakerChanged(d.participantIds);
			}
		});
	}

	private ensureRef(obj: unknown): { value: unknown } {
		if (obj && typeof obj === "object" && "value" in (obj as object)) {
			return obj as { value: unknown };
		}
		return { value: obj };
	}

	getCurrentUserId(): string | null {
		const cu = this.currentUser?.value || this.currentUser;
		return (
			((cu as Record<string, unknown>)?.user_id as string) ||
			((cu as Record<string, unknown>)?.userId as string) ||
			null
		);
	}

	private clearDisconnectGraceTimer(): void {
		if (this.disconnectGraceTimer !== null) {
			clearTimeout(this.disconnectGraceTimer);
			this.disconnectGraceTimer = null;
		}
	}

	private clearDisconnectTracking(): void {
		this.clearDisconnectGraceTimer();
		this.disconnectedAt = null;
		this.lastSocketActivityAt = Date.now();
	}

	private scheduleDisconnectGraceTimer(): void {
		if (this.sessionExpired || !this.isConnected || this.disconnectedAt == null) {
			return;
		}
		this.clearDisconnectGraceTimer();
		const elapsed = Date.now() - this.disconnectedAt;
		const remainingMs = Math.max(
			0,
			SFUConnectionManager.PASSIVE_DISCONNECT_GRACE_MS - elapsed,
		);
		this.disconnectGraceTimer = setTimeout(() => {
			this.disconnectGraceTimer = null;
			if (this.sessionExpired || !this.isConnected || this.reconnectInProgress) {
				return;
			}
			this.expireReconnectSession();
		}, remainingMs);
	}

	private markNetworkDisconnected(reason?: string, fromSocket = true): void {
		if (this.sessionExpired || !this.isConnected) {
			return;
		}
		if (reason === "io server disconnect") {
			this.expireReconnectSession();
			return;
		}
		if (this.disconnectedAt == null) {
			const now = Date.now();
			const silentMs =
				fromSocket && this.lastSocketActivityAt != null
					? Math.max(
							0,
							now -
								this.lastSocketActivityAt -
								SFUConnectionManager.HEARTBEAT_INTERVAL_MS,
						)
					: 0;
			this.disconnectedAt =
				now -
				Math.min(SFUConnectionManager.PASSIVE_DISCONNECT_GRACE_MS, silentMs);
		}
		this.scheduleDisconnectGraceTimer();
	}

	handleBrowserOffline(): void {
		this.markNetworkDisconnected(undefined, false);
	}

	hasPendingDisconnect(): boolean {
		return this.disconnectedAt !== null;
	}

	async verifySessionAfterNetworkRecovery(): Promise<void> {
		if (this.sessionExpired || !this.isConnected || this.reconnectInProgress) {
			return;
		}
		if (this.wasDisconnectedBeyondGrace()) {
			this.expireReconnectSession();
			return;
		}
		if (!this.sfuClient?.isConnected?.()) {
			if (this.sfuClient?.socket && !this.sfuClient.socket.active) {
				this.expireReconnectSession();
				return;
			}
			this.markNetworkDisconnected();
			return;
		}

		try {
			const participants = await this.sfuClient.getRoomParticipants(
				SFUConnectionManager.NETWORK_PROBE_TIMEOUT_MS,
			);
			if (this.sessionExpired || !this.isConnected) {
				return;
			}
			if (!this.isCurrentUserInParticipantList(participants)) {
				this.expireReconnectSession();
				return;
			}
			this.clearDisconnectTracking();
			await this.syncParticipantsFromServer(participants);
			void this.recoveryManager.recoverTransportIce("network_online");
		} catch (error) {
			if (this.sessionExpired || !this.isConnected) {
				return;
			}
			if (
				this.isReconnectExpiredError(error) ||
				this.wasDisconnectedBeyondGrace()
			) {
				this.expireReconnectSession((error as Error)?.message);
				return;
			}
			this.markNetworkDisconnected();
			const engine = (
				this.sfuClient.socket as unknown as {
					io?: { engine?: { close?: () => void } };
				} | null
			)?.io?.engine;
			engine?.close?.();
		}
	}

	private expireReconnectSession(reason?: string): void {
		if (this.sessionExpired) {
			return;
		}
		this.sessionExpired = true;
		this.clearDisconnectTracking();
		const message =
			reason ||
			"Phiên kết nối cuộc họp đã hết hạn do mất mạng quá 30 giây. Bạn đã rời khỏi phòng họp.";
		console.warn("SFU session expired after disconnect:", message);
		this.eventHandlers.onSessionExpired?.(message);
	}

	private isReconnectExpiredError(error: unknown): boolean {
		const err = error as Error & { code?: string };
		if (err?.code === "RECONNECT_EXPIRED") {
			return true;
		}
		return /hết hạn|rời khỏi/i.test(err?.message || "");
	}

	private wasDisconnectedBeyondGrace(): boolean {
		return (
			this.disconnectedAt != null &&
			Date.now() - this.disconnectedAt >=
				SFUConnectionManager.PASSIVE_DISCONNECT_GRACE_MS
		);
	}

	private isCurrentUserInParticipantList(participants: unknown[]): boolean {
		const currentUserId = this.getCurrentUserId();
		if (!currentUserId) {
			return false;
		}
		return (participants || []).some((participant) => {
			const p = participant as Record<string, unknown>;
			const id = (p.user_id ?? p.id ?? p.participantId) as string | undefined;
			return id === currentUserId;
		});
	}

	private async handleSocketReconnect(): Promise<void> {
		if (this.reconnectInProgress || this.sessionExpired) return;
		if (this.wasDisconnectedBeyondGrace()) {
			this.expireReconnectSession();
			return;
		}
		this.reconnectInProgress = true;
		this.initialSyncInProgress = true;

		try {
			console.log("Socket reconnected, rejoining room and syncing state...");
			if (this.lastJoinUserData) {
				try {
					await this.sfuClient.joinRoom(
						this.meetingId ?? "",
						this.lastJoinUserData,
						this.lastJoinMediaState ?? {},
						{ isReconnect: true },
					);
				} catch (joinError) {
					if (
						this.isReconnectExpiredError(joinError) ||
						this.wasDisconnectedBeyondGrace()
					) {
						this.expireReconnectSession(
							(joinError as Error)?.message,
						);
						return;
					}
					throw joinError;
				}
				if (this.wasDisconnectedBeyondGrace()) {
					this.expireReconnectSession();
					return;
				}
				this.recoveryManager.reset();
				this.mediaManager.cleanup();
				this.transportManager.cleanup();
				this.recoveryManager.setupTransportEventHandlers((disconnected) => {
					this.eventHandlers.onNetworkConnectionChange?.(disconnected);
				});
				await this.initializeDevice();
				await this.createReceiveTransport();
				await this.eventHandlers.onSocketReconnected?.();
			} else {
				this.recoveryManager.recoverTransportIce("socket_reconnect");
			}

			const participants = await this.sfuClient.getRoomParticipants();
			if (!this.isCurrentUserInParticipantList(participants)) {
				this.expireReconnectSession();
				return;
			}

			await this.syncParticipantsFromServer(participants);
			await this.flushBufferedProducers();
			this.clearDisconnectTracking();
		} catch (error) {
			if (
				this.isReconnectExpiredError(error) ||
				this.wasDisconnectedBeyondGrace()
			) {
				this.expireReconnectSession((error as Error)?.message);
				return;
			}
			console.warn(
				"Failed to restore SFU session after socket reconnect:",
				error,
			);
			if (this.isConnected && !this.sessionExpired && this.disconnectedAt != null) {
				this.scheduleDisconnectGraceTimer();
			}
		} finally {
			this.initialSyncInProgress = false;
			this.reconnectInProgress = false;
		}
	}

	async disconnect(options: { explicitLeave?: boolean } = {}): Promise<void> {
		try {
			this.isConnected = false;
			this.clearDisconnectTracking();
			this.sfuClient?.socket?.io?.off?.("ping", this.onSocketHeartbeat);
			this.sfuClient?.socket?.offAny?.(this.onSocketHeartbeat);
			this.sfuClient?.socket?.off("disconnect", this.onSocketDisconnect);
			if (options.explicitLeave && this.sfuClient?.isConnected?.()) {
				await this.sfuClient.leaveRoom();
			}
			this.recoveryManager.reset();
			this.mediaManager.cleanup();
			this.transportManager?.cleanup?.();
			if (this.sfuClient) {
				this.sfuClient.off("reconnect");
				this.sfuClient.off("participant_joined");
				this.sfuClient.off("participant_left");
				this.sfuClient.off("producer_created");
				this.sfuClient.off("producer_closed");
				this.sfuClient.off("consumer_closed");
				this.sfuClient.off("media_control_update");
				this.sfuClient.off("network_quality_update");
				this.sfuClient.off("host_control_update");
				this.sfuClient.off("screen_share_started");
				this.sfuClient.off("screen_share_stopped");
				this.sfuClient.off("active_speaker");
				await this.sfuClient.disconnect();
			}
		} catch (error) {
			console.error("Error disconnecting from SFU:", error);
		}
	}

	reset(): void {
		this.meetingId = null;
		this.currentUser = { value: null };
		this.eventHandlers = {};
		this.isConnected = false;
		this.initialSyncInProgress = false;
		this.lastJoinUserData = null;
		this.lastJoinMediaState = null;
		this.reconnectInProgress = false;
		this.sessionExpired = false;
		this.clearDisconnectTracking();
		this.lastSocketActivityAt = null;
	}
}
