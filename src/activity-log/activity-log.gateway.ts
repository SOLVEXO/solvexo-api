/* eslint-disable prettier/prettier */
import { Logger } from '@nestjs/common';
import {
  WebSocketGateway,
  WebSocketServer,
  OnGatewayConnection,
  OnGatewayDisconnect,
  SubscribeMessage,
  ConnectedSocket,
  MessageBody,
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
 * Powers the "Live" toggle on the Activity Log screen. A client connects,
 * authenticates with its JWT, then joins a room for the one store it wants
 * to watch. ActivityLogService pushes into that room after every successful
 * write — no polling needed on the frontend.
 */
@WebSocketGateway({
  namespace: '/activity-log',
  cors: { origin: socketCorsOrigin(WHITELIST), credentials: true },
})
export class ActivityLogGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(ActivityLogGateway.name);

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
      const verified = (client.data).verifiedUserId;
      if (!verified) throw new Error('Unverified');
      (client.data).userId = verified;
    } catch {
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  @SubscribeMessage('join-store')
  async handleJoinStore(@ConnectedSocket() client: Socket, @MessageBody() storeId: string) {
    const sellerId = (client.data).userId;
    if (!sellerId || !storeId) {
      client.emit('activity:error', 'storeId required');
      return;
    }

    const store = await this.databaseService.repositories.storeModel.findOne({
      _id: storeId,
      sellerId,
      isDelete: false,
    });

    if (!store) {
      client.emit('activity:error', 'Not authorized for this store');
      return;
    }

    client.join(`store:${storeId}`);
    client.emit('activity:joined', storeId);
  }

  @SubscribeMessage('leave-store')
  handleLeaveStore(@ConnectedSocket() client: Socket, @MessageBody() storeId: string) {
    client.leave(`store:${storeId}`);
  }

  /** Called by ActivityLogService right after a log entry is persisted. */
  emitNewActivity(storeId: string, entry: unknown) {
    this.server?.to(`store:${storeId}`).emit('activity:new', entry);
  }
}
