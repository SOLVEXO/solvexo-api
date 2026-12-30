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
 * Powers realtime messaging: instant unread badges, conversation reordering,
 * read receipts, typing indicators, and online presence. Clients join their
 * personal `user:{userId}` room on connect (for inbox-level events) and a
 * `conversation:{id}` room per open thread (for message-level events).
 * MessagingService calls the emit* methods after each successful write —
 * no polling needed on the frontend.
 */
@WebSocketGateway({
  namespace: '/messaging',
  cors: { origin: socketCorsOrigin(WHITELIST), credentials: true },
})
export class MessagingGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(MessagingGateway.name);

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
      (client.data).joinedConversations = new Set<string>();
      // Cached on join so `handleTyping`/`handleDisconnect` can resolve "who's
      // the other participant" without a DB round trip on every keystroke.
      (client.data).conversationMeta = new Map<string, { buyerId: string; sellerId: string }>();

      client.join(`user:${userId}`);

      // Counted through the room, so it is correct across several API copies when the Redis adapter is on.
      void this.socketCount(userId).then((count) => {
        if (count === 1) this.server.emit(`presence:${userId}`, { userId, online: true });
      }).catch(() => undefined);
    } catch {
      client.disconnect();
    }
  }

  handleDisconnect(client: Socket) {
    const userId = (client.data)?.userId;
    if (!userId) return;

    // Grace period: a page refresh / mobile network blip reconnects within seconds
    // and must not flash the person as offline.
    setTimeout(() => {
      void this.socketCount(userId).then((count) => {
        if (count === 0) this.server?.emit(`presence:${userId}`, { userId, online: false, lastSeen: new Date() });
      }).catch(() => undefined);
    }, 5000);

    const joined: Set<string> = (client.data)?.joinedConversations || new Set();
    const meta: Map<string, { buyerId: string; sellerId: string }> = (client.data)?.conversationMeta || new Map();
    joined.forEach((conversationId) => {
      client.to(`conversation:${conversationId}`).emit('typing', { conversationId, userId, isTyping: false });
      const conv = meta.get(conversationId);
      const otherUserId = conv ? (conv.buyerId === userId ? conv.sellerId : conv.buyerId) : null;
      if (otherUserId) {
        this.server?.to(`user:${otherUserId}`).emit('conversation:typing', { conversationId, userId, isTyping: false });
      }
    });

    this.logger.debug(`Client disconnected: ${client.id}`);
  }

  /** Live sockets of one person (all API copies when the Redis adapter is on, this copy otherwise). */
  private async socketCount(userId: string): Promise<number> {
    if (!this.server) return 0;
    const sockets = await this.server.in(`user:${userId}`).fetchSockets();
    return sockets.length;
  }

  async isOnline(userId: string): Promise<boolean> {
    try {
      return (await this.socketCount(userId)) > 0;
    } catch {
      return false;
    }
  }

  @SubscribeMessage('join-conversation')
  async handleJoinConversation(@ConnectedSocket() client: Socket, @MessageBody() conversationId: string) {
    const userId = (client.data).userId;
    if (!userId || !conversationId) return;

    const conv = await this.databaseService.repositories.conversationModel.findById(conversationId).lean();
    if (!conv || (conv.buyerId !== userId && conv.sellerId !== userId)) {
      client.emit('messaging:error', 'Not authorized for this conversation');
      return;
    }

    client.join(`conversation:${conversationId}`);
    (client.data).joinedConversations.add(conversationId);
    (client.data).conversationMeta.set(conversationId, { buyerId: conv.buyerId, sellerId: conv.sellerId });

    const otherUserId = conv.buyerId === userId ? conv.sellerId : conv.buyerId;
    client.emit('messaging:joined', { conversationId, otherUserId, otherOnline: await this.isOnline(otherUserId) });
  }

  @SubscribeMessage('leave-conversation')
  handleLeaveConversation(@ConnectedSocket() client: Socket, @MessageBody() conversationId: string) {
    client.leave(`conversation:${conversationId}`);
    (client.data)?.joinedConversations?.delete(conversationId);
  }

  @SubscribeMessage('typing')
  handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: { conversationId: string; isTyping: boolean },
  ) {
    const userId = (client.data).userId;
    if (!userId || !body?.conversationId) return;
    client.to(`conversation:${body.conversationId}`).emit('typing', {
      conversationId: body.conversationId,
      userId,
      isTyping: !!body.isTyping,
    });

    // Also reach the other participant's personal room — the conversation-
    // room broadcast above only lands if they have this exact thread open;
    // this is what lets the inbox list itself show "typing…" on a
    // conversation the recipient hasn't opened yet, WhatsApp-style.
    const meta: Map<string, { buyerId: string; sellerId: string }> | undefined = (client.data)?.conversationMeta;
    const conv = meta?.get(body.conversationId);
    const otherUserId = conv ? (conv.buyerId === userId ? conv.sellerId : conv.buyerId) : null;
    if (otherUserId) {
      this.server?.to(`user:${otherUserId}`).emit('conversation:typing', {
        conversationId: body.conversationId,
        userId,
        isTyping: !!body.isTyping,
      });
    }
  }

  @SubscribeMessage('presence:check')
  async handlePresenceCheck(@ConnectedSocket() client: Socket, @MessageBody() userIds: string[]) {
    if (!Array.isArray(userIds)) return;
    const statuses = await Promise.all(userIds.slice(0, 200).map(async (id) => ({ userId: id, online: await this.isOnline(id) })));
    client.emit('presence:status', statuses);
  }

  // ── Called by MessagingService after DB writes ────────────────────────────

  emitNewMessage(conversationId: string, message: unknown) {
    this.server?.to(`conversation:${conversationId}`).emit('message:new', message);
  }

  emitMessageEdited(conversationId: string, message: unknown) {
    this.server?.to(`conversation:${conversationId}`).emit('message:edited', message);
  }

  emitMessageDeleted(conversationId: string, messageId: string) {
    this.server?.to(`conversation:${conversationId}`).emit('message:deleted', { messageId });
  }

  emitMessagesSeen(conversationId: string, userId: string, lastMessageId: string) {
    this.server?.to(`conversation:${conversationId}`).emit('message:seen', { conversationId, userId, lastMessageId });
  }

  emitMessageReaction(conversationId: string, messageId: string, reactions: unknown) {
    this.server?.to(`conversation:${conversationId}`).emit('message:reaction', { messageId, reactions });
  }

  /** Pushed to each participant's personal room — drives inbox reordering + unread badge without opening the thread. */
  emitConversationUpdate(participantIds: string[], conversation: unknown) {
    participantIds.forEach((id) => this.server?.to(`user:${id}`).emit('conversation:update', conversation));
  }
}
