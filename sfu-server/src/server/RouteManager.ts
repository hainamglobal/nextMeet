import fs from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import * as jwt from 'jsonwebtoken';
import type { MediasoupManager } from '../mediasoup/MediasoupManager';
import type { HealthStats, JWTPayload } from '../types';
import { loggers } from '../utils/logger';
import type { SocketHandlerManager } from './SocketHandlerManager';

export class RouteManager {
	private app: Application;
	private mediasoup: MediasoupManager;
	private jwtSecret: string;
	private socketHandlerManager?: SocketHandlerManager;

	private static version: string = RouteManager.readVersion();

	private static readVersion(): string {
		try {
			const pkgPath = path.join(__dirname, '..', '..', 'package.json');
			const raw = fs.readFileSync(pkgPath, 'utf8');
			const json = JSON.parse(raw) as { version?: string };
			return json.version ?? 'unknown';
		} catch (_err) {
			return 'unknown';
		}
	}

	constructor(
		app: Application,
		mediasoup: MediasoupManager,
		jwtSecret: string,
		socketHandlerManager?: SocketHandlerManager,
	) {
		this.app = app;
		this.mediasoup = mediasoup;
		this.jwtSecret = jwtSecret;
		this.socketHandlerManager = socketHandlerManager;
	}

	setupRoutes(): void {
		this.app.get('/', (_req: Request, res: Response) => {
			res.json({
				message: 'Frappe Meet SFU Server is running',
				version: RouteManager.version,
				timestamp: new Date().toISOString(),
			});
		});

		this.app.get('/health', (_req: Request, res: Response) => {
			const stats: HealthStats = {
				status: 'healthy',
				uptime: process.uptime(),
				rooms: this.mediasoup.rooms.getRoomCount(),
				peers: this.mediasoup.peers.getPeerCount(),
			};
			res.json(stats);
		});

		this.app.post('/internal/presence', (req: Request, res: Response) => {
			const authorization = req.header('Authorization') || '';
			const token = authorization.startsWith('Bearer ')
				? authorization.slice(7)
				: '';
			if (!token) {
				res.sendStatus(401);
				return;
			}

			let claims: jwt.JwtPayload;
			try {
				claims = jwt.verify(token, this.jwtSecret) as jwt.JwtPayload;
			} catch (_error) {
				res.sendStatus(401);
				return;
			}

			if (
				claims.scope !== 'presence-list' ||
				typeof claims.site !== 'string' ||
				!claims.site
			) {
				res.sendStatus(403);
				return;
			}

			const meetingIds = req.body?.meeting_ids;
			if (
				!Array.isArray(meetingIds) ||
				meetingIds.length > 100 ||
				meetingIds.some(
					(id) =>
						typeof id !== 'string' ||
						!id ||
						id.length > 140 ||
						id.includes('::') ||
						!Array.isArray(claims.meeting_ids) ||
						!claims.meeting_ids.includes(id),
				)
			) {
				res.status(400).json({ error: 'Invalid meeting_ids' });
				return;
			}

			const counts: Record<string, number> = {};
			for (const meetingId of meetingIds) {
				const roomId = `${claims.site}::${meetingId}`;
				counts[meetingId] = this.mediasoup.getRoomParticipants(roomId).length;
			}
			res.json({ counts });
		});

		this.app.post(/^\/(?:.*\/)?leave$/, async (req: Request, res: Response) => {
			if (!this.socketHandlerManager) {
				res.sendStatus(503);
				return;
			}

			let parsedBody: Record<string, unknown> = {};
			if (typeof req.body === 'string' && req.body.trim()) {
				try {
					const parsed = JSON.parse(req.body) as unknown;
					if (parsed && typeof parsed === 'object') {
						parsedBody = parsed as Record<string, unknown>;
					}
				} catch {
					res.status(400).json({ error: 'Invalid JSON body' });
					return;
				}
			} else if (req.body && typeof req.body === 'object') {
				parsedBody = req.body as Record<string, unknown>;
			}

			const authorization = req.header('Authorization') || '';
			const bearerToken = authorization.startsWith('Bearer ')
				? authorization.slice(7).trim()
				: '';
			const bodyToken =
				typeof parsedBody.token === 'string' ? parsedBody.token.trim() : '';
			const token = bearerToken || bodyToken;

			if (!token) {
				res.sendStatus(401);
				return;
			}

			let claims: JWTPayload;
			try {
				claims = jwt.verify(token, this.jwtSecret) as JWTPayload;
			} catch {
				res.sendStatus(401);
				return;
			}

			if (
				claims.scope !== 'full' ||
				typeof claims.user_id !== 'string' ||
				!claims.user_id ||
				typeof claims.meeting_id !== 'string' ||
				!claims.meeting_id
			) {
				res.sendStatus(403);
				return;
			}

			const requestedRoomId =
				typeof parsedBody.roomId === 'string' ? parsedBody.roomId.trim() : '';
			if (requestedRoomId && requestedRoomId !== claims.meeting_id) {
				res.sendStatus(403);
				return;
			}

			const scopedRoomId = claims.site
				? `${claims.site}::${claims.meeting_id}`
				: claims.meeting_id;

			try {
				await this.socketHandlerManager.handleHttpLeave(
					scopedRoomId,
					claims.user_id,
					{
						meetingId: claims.meeting_id,
						site: claims.site,
						presenceHostName: claims.presence_host_name,
						presenceCallbackUrl: claims.presence_callback_url,
					},
				);
				res.json({ success: true });
			} catch (error) {
				loggers.socketHandler.warn(
					'HTTP leave cleanup failed for %s: %s',
					claims.user_id,
					(error as Error).message,
				);
				res.status(500).json({ error: 'Failed to leave room' });
			}
		});

		this.app.post(
			/^\/(?:.*\/)?leave$/,
			async (req: Request, res: Response) => {
				if (!this.socketHandlerManager) {
					res.sendStatus(503);
					return;
				}

				let parsedBody: Record<string, unknown> = {};
				if (typeof req.body === 'string' && req.body.trim()) {
					try {
						const parsed = JSON.parse(req.body) as unknown;
						if (parsed && typeof parsed === 'object') {
							parsedBody = parsed as Record<string, unknown>;
						}
					} catch {
						res.status(400).json({ error: 'Invalid JSON body' });
						return;
					}
				} else if (req.body && typeof req.body === 'object') {
					parsedBody = req.body as Record<string, unknown>;
				}

				const authorization = req.header('Authorization') || '';
				const bearerToken = authorization.startsWith('Bearer ')
					? authorization.slice(7).trim()
					: '';
				const bodyToken =
					typeof parsedBody.token === 'string' ? parsedBody.token.trim() : '';
				const token = bearerToken || bodyToken;

				if (!token) {
					res.sendStatus(401);
					return;
				}

				let claims: JWTPayload;
				try {
					claims = jwt.verify(token, this.jwtSecret) as JWTPayload;
				} catch {
					res.sendStatus(401);
					return;
				}

				if (
					claims.scope !== 'full' ||
					typeof claims.user_id !== 'string' ||
					!claims.user_id ||
					typeof claims.meeting_id !== 'string' ||
					!claims.meeting_id
				) {
					res.sendStatus(403);
					return;
				}

				const requestedRoomId =
					typeof parsedBody.roomId === 'string' ? parsedBody.roomId.trim() : '';
				if (requestedRoomId && requestedRoomId !== claims.meeting_id) {
					res.sendStatus(403);
					return;
				}

				const scopedRoomId = claims.site
					? `${claims.site}::${claims.meeting_id}`
					: claims.meeting_id;

				try {
					await this.socketHandlerManager.handleHttpLeave(
						scopedRoomId,
						claims.user_id,
						{
							meetingId: claims.meeting_id,
							site: claims.site,
							presenceHostName: claims.presence_host_name,
							presenceCallbackUrl: claims.presence_callback_url,
						},
					);
					res.json({ success: true });
				} catch (error) {
					loggers.socketHandler.warn(
						'HTTP leave cleanup failed for %s: %s',
						claims.user_id,
						(error as Error).message,
					);
					res.status(500).json({ error: 'Failed to leave room' });
				}
			},
		);
	}
}
