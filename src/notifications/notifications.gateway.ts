/* eslint-disable prettier/prettier */
import { Logger } from '@nestjs/common';
import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
} from '@nestjs/websockets';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { DatabaseService } from '@/database/databaseservice';
import { RedisService } from '@/redis/redis.service';
import { verifySocketToken } from '@/common/socket-auth.util';
import { socketCorsOrigin } from '@/common/dev-surface.util';

const WHITELIST = [
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:5174',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
  'https://staging.solvexo.store',
  'https://solvexo.store',
  'https://www.solvexo.store',
  'https://api.edudeen.com',
];

/**
 * Realtime delivery for the notification inbox — badge counts and new-item
 * pushes while the app is foregrounded. Mirrors MessagingGateway's shape:
 * clients join a personal `user:{userId}` room on connect; NotificationsService
 * calls the emit* methods after each persisted write. Background/killed-app
 * delivery goes through FCM (FirebaseAdminService) instead, not this socket.
 */
@WebSocketGateway({
  namespace: '/notifications',
  cors: { origin: socketCorsOrigin(WHITELIST), credentials: true },
})
export class NotificationsGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(NotificationsGateway.name);

  constructor(
    private readonly jwtService: JwtService,
    private readonly databaseService: DatabaseService,
    private readonly redisService: RedisService,
  ) {}

  // Verified BEFORE the socket connects (same rules as the HTTP guard), so a
  // revoked/suspended/expired session never gets in and no event can race it.
  afterInit(server: Server) {
    server.use(async (socket, next) => {
      try {
        const token = (socket.handshake.auth?.token || socket.handshake.query?.token) as string;
        const payload = await verifySocketToken(token, this.jwtService, this.redisService, this.databaseService);
        socket.data.verifiedUserId = payload.sub;
        next();
      } catch {
        next(new Error('Unauthorized'));
      }
    });
  }


  handleConnection(client: Socket) {
    try {
      const userId = (client.data).verifiedUserId;
      if (!userId) throw new Error('Unverified');
      (client.data).userId = userId;
      client.join(`user:${userId}`);
    } catch {
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  emitNewNotification(userId: string, notification: unknown) {
    this.server?.to(`user:${userId}`).emit('notification:new', notification);
  }

  emitUnreadCount(userId: string, unreadCount: number) {
    this.server?.to(`user:${userId}`).emit('notification:unread-count', { unreadCount });
  }
}
