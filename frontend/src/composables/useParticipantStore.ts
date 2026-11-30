import { defineStore } from "pinia";
import { ref } from "vue";

export interface ParticipantStore {
	participants: Record<string, unknown>;
	remoteVideos: Record<string, HTMLVideoElement>;
	activeSpeakerIds: string[];
	stableSpeakerIds: string[];
	speakerStartTimes: Record<string, number>;
	addParticipant: (participant: Record<string, unknown>) => void;
	removeParticipant: (participantId: string) => void;
	updateParticipant: (
		participantId: string,
		updates: Record<string, unknown>,
	) => void;
	getParticipantName: (participantId: string) => string;
	$reset: () => void;
}

export const useParticipantStore = defineStore("participant", () => {
	const participants = ref<Record<string, unknown>>({});
	const remoteVideos = ref<Record<string, HTMLVideoElement>>({});
	const activeSpeakerIds = ref<string[]>([]);
	const stableSpeakerIds = ref<string[]>([]);
	const speakerStartTimes = ref<Record<string, number>>({});

	function addParticipant(participant: Record<string, unknown>) {
		const userId = participant.user_id as string;
		if (!userId) return;

		// Create new object to trigger Vue reactivity
		const newParticipants = { ...participants.value };

		// Check for duplicates when re-adding a participant
		if (newParticipants[userId]) {
			console.warn(
				`Participant ${userId} already exists in store, updating instead`,
			);
			newParticipants[userId] = { ...newParticipants[userId], ...participant };
		} else {
			newParticipants[userId] = participant;
		}

		participants.value = newParticipants;
		console.log(`Participant ${userId} added/updated in store`);
	}

	function removeParticipant(participantId: string) {
		// Clean up video element and audio tracks
		const videoEl = remoteVideos.value[participantId];
		const srcObj = (videoEl as HTMLVideoElement)?.srcObject;
		if (srcObj instanceof MediaStream) {
			for (const track of srcObj.getTracks()) {
				track.stop();
			}
			(videoEl as HTMLVideoElement).srcObject = null;
		}

		// Use new object for reactivity - for remoteVideos
		const newRemoteVideos = { ...remoteVideos.value };
		delete newRemoteVideos[participantId];
		remoteVideos.value = newRemoteVideos;

		// Use new object for reactivity - for participants
		const newParticipants = { ...participants.value };
		delete newParticipants[participantId];
		participants.value = newParticipants;

		console.log(`Participant ${participantId} removed from store`);
	}

	function updateParticipant(
		participantId: string,
		updates: Record<string, unknown>,
	) {
		const participant = participants.value[participantId] as
			| Record<string, unknown>
			| undefined;
		if (participant) {
			// Create new object to trigger Vue reactivity
			const newParticipants = { ...participants.value };
			newParticipants[participantId] = { ...participant, ...updates };
			participants.value = newParticipants;
			console.log(`Participant ${participantId} updated in store`);
		}
	}

	function getParticipantName(participantId: string): string {
		const participant = participants.value[participantId] as
			| Record<string, unknown>
			| undefined;
		return (participant?.user_name as string) || participantId;
	}

	function $reset() {
		// Create completely new objects to ensure Vue reactivity
		participants.value = {};
		remoteVideos.value = {};
		activeSpeakerIds.value = [];
		stableSpeakerIds.value = [];
		speakerStartTimes.value = {};
		console.log("Participant store reset");
	}

	return {
		participants,
		remoteVideos,
		activeSpeakerIds,
		stableSpeakerIds,
		speakerStartTimes,
		addParticipant,
		removeParticipant,
		updateParticipant,
		getParticipantName,
		$reset,
	};
});
