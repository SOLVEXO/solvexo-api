/* eslint-disable prettier/prettier */
import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { Types } from 'mongoose';
import { DatabaseService } from '@/database/databaseservice';
import { UploadService } from '@/upload/upload.service';
import { RedisService } from '@/redis/redis.service';
import { StartConversationDto } from './dto/start-conversation.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { EditMessageDto } from './dto/edit-message.dto';
import { BlockDto } from './dto/block.dto';
import { ReportDto } from './dto/report.dto';
import { MessagingGateway } from './messaging.gateway';
import { NotificationsService } from '@/notifications/notifications.service';
import { NOTIFICATION_TYPES } from '@/notifications/notification.types';
import { fetchLinkPreview, LinkPreviewResult } from '@/common/link-preview.util';
import { StoreChatSettingsService } from '@/store-chat-settings/store-chat-settings.service';

@Injectable()
export class MessagingService {
  constructor(
    private readonly db: DatabaseService,
    private readonly uploadService: UploadService,
    private readonly gateway: MessagingGateway,
    private readonly notificationsService: NotificationsService,
    private readonly redisService: RedisService,
    private readonly chatSettings: StoreChatSettingsService,
  ) { }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private get convModel() { return this.db.repositories.conversationModel; }
  private get msgModel() { return this.db.repositories.messageModel; }
  private get blkModel() { return this.db.repositories.blockModel; }
  private get rptModel() { return this.db.repositories.reportModel; }

  private async getConversationOrThrow(conversationId: string) {
    if (!Types.ObjectId.isValid(conversationId)) throw new BadRequestException('Invalid conversation ID');
    const conv = await this.convModel.findById(conversationId);
    if (!conv) throw new NotFoundException('Conversation not found');
    return conv;
  }

  private async getMessageOrThrow(messageId: string) {
    if (!Types.ObjectId.isValid(messageId)) throw new BadRequestException('Invalid message ID');
    const msg = await this.msgModel.findById(messageId);
    if (!msg) throw new NotFoundException('Message not found');
    return msg;
  }

  // Access is decided by whether this account is actually a participant in
  // THIS conversation (its buyerId or sellerId), never by the account's JWT
  // role — an account can be a buyer in one conversation and a seller (of a
  // different store) in another, so role alone can't tell you which side
  // you're on here.
  private assertConversationAccess(conv: any, userId: string, role: string, callerStoreId?: string | null) {
    if (role === 'admin') return;
    const isParticipant = conv.buyerId.toString() === userId || conv.sellerId.toString() === userId;
    if (!isParticipant) throw new ForbiddenException('Access denied');
    // A staff session is scoped to exactly one store's inbox — its acting
    // identity resolves to the owning seller (via `actingSellerId`), which
    // would otherwise pass the participant check above for EVERY store
    // that seller owns. Pin a staff caller to their own JWT-assigned store
    // so Messaging can never leak a different store's conversation just
    // because the same seller happens to own both — the storeId route-
    // param pin `PermissionsGuard` does for every other module can't apply
    // here since this controller has no `:storeId` route param at all.
    if (role === 'staff' && callerStoreId && conv.storeId?.toString() !== callerStoreId) {
      throw new ForbiddenException('Access denied');
    }
  }

  // Spam detection hook: score based on URL density and length
  private spamScore(text: string | undefined): number {
    if (!text) return 0;
    const urlMatches = (text.match(/https?:\/\//gi) || []).length;
    if (urlMatches > 5) return 3;
    if (urlMatches > 2) return 1;
    return 0;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // CONVERSATIONS
  // ═══════════════════════════════════════════════════════════════════════════

  async startOrGetConversation(buyerId: string, dto: StartConversationDto, storeId: string) {
    const store = await this.db.repositories.storeModel.findById(storeId);
    if (!store || store.isDelete) throw new NotFoundException('Store not found');
    if (store.sellerId.toString() === buyerId) throw new BadRequestException('You cannot message your own store');

    // Check if buyer is blocked by seller or vice versa
    const block = await this.blkModel.findOne({
      $or: [
        { blockerId: store.sellerId.toString(), targetId: buyerId },
        { blockerId: buyerId, targetId: store.sellerId.toString() },
      ],
    });
    if (block) throw new ForbiddenException('Cannot start conversation — block is in place');

    const conv = await this.convModel.findOneAndUpdate(
      { buyerId, storeId },
      {
        $setOnInsert: {
          buyerId,
          storeId,
          sellerId: store.sellerId.toString(),
          buyerUnread: 0,
          sellerUnread: 0,
          isPriority: false,
        },
      },
      { upsert: true, new: true },
    );

    // Restore if soft-deleted by buyer
    if (conv.deletedByBuyer) {
      conv.deletedByBuyer = false;
      await conv.save();
    }

    // No membership perks exist any more — clear a stale "priority" flag left on
    // a conversation that was created while the (removed) VIP plans existed.
    if (conv.isPriority) {
      conv.isPriority = false;
      await conv.save();
    }

    return conv;
  }

  async getConversations(userId: string, role: string, query: any, userStoreId?: string | null) {
    const page = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(50, parseInt(query.limit) || 20);
    const skip = (page - 1) * limit;

    let filter: any = {};

    // Disambiguate by the query shape, not the account's JWT role: a
    // storeId means "show me this store's inbox" (only that store's owner
    // may pass it); no storeId means "show me MY OWN conversations as a
    // buyer" — which must work even for an account that also happens to
    // have a seller role elsewhere.
    if (role === 'admin') {
      if (query.storeId) filter.storeId = query.storeId;
      if (query.buyerId) filter.buyerId = query.buyerId;
    } else if (query.storeId) {
      const store = await this.db.repositories.storeModel.findById(query.storeId);
      if (!store || store.sellerId.toString() !== userId) throw new ForbiddenException('Access denied');
      // Pin a staff caller to their own assigned store's inbox — the check
      // above only proves the SELLER owns `query.storeId`, which passes for
      // every store that seller has (since a staff caller's identity
      // resolves to the owning seller) — see assertConversationAccess's
      // own doc comment for the full reasoning.
      if (role === 'staff' && userStoreId && query.storeId !== userStoreId) throw new ForbiddenException('Access denied');
      filter = { storeId: query.storeId, deletedBySeller: false };
      if (query.isArchived !== undefined) filter.isArchived = query.isArchived === 'true';
      if (query.isPinned !== undefined) filter.isPinned = query.isPinned === 'true';
    } else {
      filter = { buyerId: userId, deletedByBuyer: false };
      // A per-store-account buyer can only ever have started conversations
      // with their own bound store (startOrGetConversation enforces this
      // too) — narrow explicitly anyway so a conversation from before that
      // enforcement existed, or one made under a different app build,
      // never shows up in this app's inbox/badge count.
      if (userStoreId) filter.storeId = userStoreId;
    }

    if (query.q) {
      filter['lastMessage.text'] = { $regex: query.q, $options: 'i' };
    }

    // (Legacy) conversations still flagged priority sort above regular ones, seller inbox only.
    const sort: any = query.storeId ? { isPriority: -1, updatedAt: -1 } : { updatedAt: -1 };

    const [conversations, total] = await Promise.all([
      this.convModel.find(filter).sort(sort).skip(skip).limit(limit).lean(),
      this.convModel.countDocuments(filter),
    ]);

    // Attach buyer/store info
    const buyerIds = [...new Set(conversations.map((c: any) => c.buyerId))];
    const storeIds = [...new Set(conversations.map((c: any) => c.storeId))];

    const [buyers, stores] = await Promise.all([
      this.db.repositories.userModel.find({ _id: { $in: buyerIds } }).select('name profileImage').lean(),
      this.db.repositories.storeModel.find({ _id: { $in: storeIds } }).select('name logo slug badges').lean(),
    ]);

    const buyerMap = Object.fromEntries(buyers.map((b: any) => [b._id.toString(), b]));
    const storeMap = Object.fromEntries(stores.map((s: any) => [s._id.toString(), s]));

    const enriched = conversations.map((c: any) => ({
      ...c,
      buyer: buyerMap[c.buyerId] || null,
      store: storeMap[c.storeId] || null,
    }));

    return { conversations: enriched, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async getConversationById(userId: string, role: string, conversationId: string, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    const [buyer, store] = await Promise.all([
      this.db.repositories.userModel.findById(conv.buyerId).select('name profileImage email').lean(),
      this.db.repositories.storeModel.findById(conv.storeId).select('name logo slug badges').lean(),
    ]);

    return { ...conv.toObject(), buyer, store };
  }

  async archiveConversation(sellerId: string, conversationId: string, archive: boolean, role?: string, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    if (conv.sellerId.toString() !== sellerId) throw new ForbiddenException('Access denied');
    if (role === 'staff' && callerStoreId && conv.storeId?.toString() !== callerStoreId) throw new ForbiddenException('Access denied');
    conv.isArchived = archive;
    await conv.save();
    return { isArchived: conv.isArchived };
  }

  async pinConversation(sellerId: string, conversationId: string, pin: boolean, role?: string, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    if (conv.sellerId.toString() !== sellerId) throw new ForbiddenException('Access denied');
    if (role === 'staff' && callerStoreId && conv.storeId?.toString() !== callerStoreId) throw new ForbiddenException('Access denied');
    conv.isPinned = pin;
    await conv.save();
    return { isPinned: conv.isPinned };
  }

  async muteConversation(sellerId: string, conversationId: string, mute: boolean, role?: string, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    if (conv.sellerId.toString() !== sellerId) throw new ForbiddenException('Access denied');
    if (role === 'staff' && callerStoreId && conv.storeId?.toString() !== callerStoreId) throw new ForbiddenException('Access denied');
    conv.isMuted = mute;
    await conv.save();
    return { isMuted: conv.isMuted };
  }

  async deleteConversationForSelf(userId: string, role: string, conversationId: string, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    if (conv.buyerId.toString() === userId) conv.deletedByBuyer = true;
    else conv.deletedBySeller = true;
    await conv.save();
    return { deleted: true };
  }

  async searchConversations(userId: string, role: string, q: string, storeId?: string, callerStoreId?: string | null) {
    if (!q || q.trim().length < 2) throw new BadRequestException('Search query must be at least 2 characters');

    const filter: any = {};
    if (storeId) {
      const store = await this.db.repositories.storeModel.findById(storeId);
      if (!store || store.sellerId.toString() !== userId) throw new ForbiddenException('Access denied');
      if (role === 'staff' && callerStoreId && storeId !== callerStoreId) throw new ForbiddenException('Access denied');
      filter.storeId = storeId;
    } else {
      filter.buyerId = userId;
    }

    // Search in last message text
    filter['lastMessage.text'] = { $regex: q.trim(), $options: 'i' };

    const results = await this.convModel.find(filter).sort({ updatedAt: -1 }).limit(30).lean();
    return results;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MESSAGES
  // ═══════════════════════════════════════════════════════════════════════════

  async sendMessage(userId: string, role: string, conversationId: string, dto: SendMessageDto, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);
    // Which side of THIS conversation the sender is on — not their JWT role,
    // since the same account can be a buyer here and a seller elsewhere.
    const iAmBuyer = conv.buyerId.toString() === userId;
    const senderRole = iAmBuyer ? 'user' : 'seller';

    // Block check
    if (conv.blockedByBuyer || conv.blockedBySeller) {
      throw new ForbiddenException('Cannot send message — conversation is blocked');
    }

    // Validate content
    if (dto.type === 'text' && (!dto.text || !dto.text.trim())) {
      throw new BadRequestException('text is required for type "text"');
    }
    if (dto.type === 'product_share' && !dto.productShare?.productId) {
      throw new BadRequestException('productShare.productId is required for type "product_share"');
    }
    if (['image', 'video', 'pdf', 'document', 'voice'].includes(dto.type) && (!dto.attachments || !dto.attachments.length)) {
      throw new BadRequestException('attachments are required for this message type');
    }

    // Auto-fetch product details for product share
    let productShareSnapshot: any = null;
    if (dto.type === 'product_share') {
      const product = await this.db.repositories.productModel.findById(dto.productShare!.productId);
      if (!product) throw new NotFoundException('Product not found');

      // Get lowest variant price
      const variants = await this.db.repositories.productVariantModel
        .find({ productId: dto.productShare!.productId, isDelete: false })
        .sort({ price: 1 })
        .limit(1)
        .lean();

      productShareSnapshot = {
        productId: product._id.toString(),
        title: product.name,
        price: variants[0]?.price ?? 0,
        image: product.images?.[0] || null,
        slug: product.slug,
      };
    }

    // Spam scoring
    const score = this.spamScore(dto.text);

    const message = await this.msgModel.create({
      conversationId,
      senderId: userId,
      senderRole,
      type: dto.type,
      text: dto.text?.trim() || null,
      attachments: dto.attachments || [],
      productShare: productShareSnapshot,
      replyTo: dto.replyTo || null,
      forwardedFrom: dto.isForwarded && dto.forwardedFrom ? dto.forwardedFrom : null,
      status: 'sent',
      spamScore: score,
      isFlagged: score >= 3,
      // Resolved client-side (before send) via GET messages/link-preview —
      // baked in once here, never re-resolved per-viewer.
      linkPreview: dto.type === 'text' && dto.linkPreview ? {
        url: dto.linkPreview.url,
        title: dto.linkPreview.title || null,
        description: dto.linkPreview.description || null,
        image: dto.linkPreview.image || null,
        siteName: dto.linkPreview.siteName || null,
      } : null,
    });

    // Update conversation: last message snapshot + unread counter
    const lastMessageSnapshot = {
      messageId: message._id.toString(),
      text: dto.text?.trim() || null,
      type: dto.type,
      senderId: userId,
      senderRole,
      sentAt: new Date(),
    };

    const unreadIncrement = iAmBuyer ? { sellerUnread: 1 } : { buyerUnread: 1 };

    const updatedConv = await this.convModel.findByIdAndUpdate(conversationId, {
      lastMessage: lastMessageSnapshot,
      $inc: unreadIncrement,
      // A new message reactivates the conversation for both sides, whoever sent it.
      deletedByBuyer: false,
      deletedBySeller: false,
    }, { new: true }).lean();

    this.gateway.emitNewMessage(conversationId, message);
    if (updatedConv) {
      this.gateway.emitConversationUpdate([conv.buyerId, conv.sellerId], updatedConv);
    }

    // Only raise an inbox/push notification if the recipient isn't actively viewing the
    // thread — avoids double-buzzing someone who already sees the message live via socket.
    const recipientId = iAmBuyer ? conv.sellerId : conv.buyerId;
    const recipientRole = iAmBuyer ? 'seller' : 'user';
    if (!(await this.gateway.isOnline(recipientId))) {
      this.notificationsService.notify({
        recipientId,
        recipientRole,
        storeId: conv.storeId,
        type: NOTIFICATION_TYPES.NEW_MESSAGE,
        title: 'New message',
        body: dto.type === 'text' ? dto.text!.trim().slice(0, 120) : 'Sent an attachment',
        data: { conversationId },
      }).catch(() => {});
    }

    if (iAmBuyer) void this.maybeAutoReply(conv, conversationId);

    return message;
  }

  /** The store's automatic reply (seller chat settings): sent as the seller, at most once per 12 h per conversation, and
   *  only when the seller switched it on (and, if chosen, only while the store is closed). Never throws into the buyer's send. */
  private async maybeAutoReply(conv: any, conversationId: string) {
    try {
      if (!conv.storeId) return;
      const text = await this.chatSettings.autoReplyFor(String(conv.storeId));
      if (!text) return;
      const since = new Date(Date.now() - 12 * 60 * 60 * 1000);
      const recent = await this.msgModel.findOne({ conversationId, isAutoReply: true, createdAt: { $gte: since } }).select('_id').lean();
      if (recent) return;
      const sellerId = String(conv.sellerId);
      const message = await this.msgModel.create({
        conversationId, senderId: sellerId, senderRole: 'seller', type: 'text', text, attachments: [],
        status: 'sent', isAutoReply: true, spamScore: 0, isFlagged: false,
      });
      const updatedConv = await this.convModel.findByIdAndUpdate(conversationId, {
        lastMessage: { messageId: message._id.toString(), text, type: 'text', senderId: sellerId, senderRole: 'seller', sentAt: new Date() },
        $inc: { buyerUnread: 1 },
      }, { new: true }).lean();
      this.gateway.emitNewMessage(conversationId, message);
      if (updatedConv) this.gateway.emitConversationUpdate([conv.buyerId, conv.sellerId], updatedConv);
    } catch (err) {
      console.error('[messaging] auto-reply failed', err);
    }
  }

  async getMessages(userId: string, role: string, conversationId: string, query: any, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    const limit = Math.min(50, parseInt(query.limit) || 30);
    const filter: any = {
      conversationId,
      deletedByUsers: { $ne: userId }, // exclude messages deleted by this user
    };

    // Cursor-based pagination: load messages older than the cursor
    if (query.before && Types.ObjectId.isValid(query.before)) {
      filter._id = { $lt: new Types.ObjectId(query.before) };
    }

    const messages = await this.msgModel
      .find(filter)
      .sort({ _id: -1 }) // newest first
      .limit(limit + 1)
      .lean();

    const hasMore = messages.length > limit;
    if (hasMore) messages.pop();
    const nextCursor = hasMore ? (messages[messages.length - 1] as any)._id.toString() : null;

    // Auto-deliver: mark messages from the other side as delivered if they were only 'sent'
    const otherSideSenderIds = messages
      .filter((m: any) => m.senderId !== userId && m.status === 'sent')
      .map((m: any) => m._id);

    if (otherSideSenderIds.length) {
      await this.msgModel.updateMany(
        { _id: { $in: otherSideSenderIds } },
        { $set: { status: 'delivered' } },
      );
    }

    // `.lean()` skips Mongoose's schema-default hydration, so a message
    // created before `reactions`/`linkPreview` existed on the schema comes
    // back with those keys simply absent, not `[]`/`null` — normalize here
    // rather than relying on every frontend consumer to guard against
    // `undefined` (the reaction-toggle logic in particular calls `.find()`
    // on this array, which would throw on an old message otherwise).
    const normalized = messages.map((m: any) => ({
      ...m,
      reactions: m.reactions ?? [],
      linkPreview: m.linkPreview ?? null,
    }));

    return { messages: normalized.reverse(), nextCursor, hasMore }; // reverse so oldest-first for display
  }

  async editMessage(userId: string, messageId: string, dto: EditMessageDto, role?: string, callerStoreId?: string | null) {
    const message = await this.getMessageOrThrow(messageId);
    if (message.senderId.toString() !== userId) throw new ForbiddenException('You can only edit your own messages');
    // A staff caller's identity resolves to the owning seller (same id
    // regardless of which store/staff member actually sent it), so the
    // senderId check above alone can't tell apart "my own store's message"
    // from "a different store this same seller owns" — pin explicitly.
    if (role === 'staff' && callerStoreId) {
      const conv = await this.convModel.findById(message.conversationId).select('storeId').lean();
      if (conv && (conv as any).storeId?.toString() !== callerStoreId) throw new ForbiddenException('Access denied');
    }
    if (message.type !== 'text') throw new BadRequestException('Only text messages can be edited');
    if (message.isDeleted) throw new BadRequestException('Cannot edit a deleted message');

    const EDIT_WINDOW_MS = 30 * 60 * 1000; // 30 minutes
    const age = Date.now() - new Date((message as any).createdAt).getTime();
    if (age > EDIT_WINDOW_MS) throw new BadRequestException('Edit window has expired — messages can only be edited within 30 minutes of sending');

    message.text = dto.text.trim();
    message.isEdited = true;
    message.editedAt = new Date();
    await message.save();
    this.gateway.emitMessageEdited(message.conversationId, message);
    return message;
  }

  async deleteMessageForSelf(userId: string, messageId: string, role?: string, callerStoreId?: string | null) {
    const message = await this.getMessageOrThrow(messageId);

    // Ensure user is part of the conversation
    const conv = await this.convModel.findById(message.conversationId);
    if (!conv) throw new NotFoundException('Conversation not found');
    if (conv.buyerId.toString() !== userId && conv.sellerId.toString() !== userId) {
      throw new ForbiddenException('Access denied');
    }
    if (role === 'staff' && callerStoreId && conv.storeId?.toString() !== callerStoreId) {
      throw new ForbiddenException('Access denied');
    }

    if (!message.deletedByUsers.includes(userId)) {
      message.deletedByUsers.push(userId);
    }

    // If both sides deleted: mark as fully deleted
    const bothDeleted =
      message.deletedByUsers.includes(conv.buyerId.toString()) &&
      message.deletedByUsers.includes(conv.sellerId.toString());

    if (bothDeleted) {
      message.isDeleted = true;
      message.deletedAt = new Date();
    }

    await message.save();
    this.gateway.emitMessageDeleted(message.conversationId, messageId);
    return { deleted: true };
  }

  async markSeen(userId: string, role: string, conversationId: string, lastMessageId: string, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    if (!Types.ObjectId.isValid(lastMessageId)) throw new BadRequestException('Invalid message ID');

    const targetMsg = await this.msgModel.findById(lastMessageId);
    if (!targetMsg || targetMsg.conversationId !== conversationId) {
      throw new BadRequestException('Message does not belong to this conversation');
    }

    const seenAt = new Date();

    // Mark all messages up to lastMessageId (sent by the other side) as seen by this user
    await this.msgModel.updateMany(
      {
        conversationId,
        senderId: { $ne: userId },
        _id: { $lte: new Types.ObjectId(lastMessageId) },
        'seenBy.userId': { $ne: userId },
        status: { $ne: 'seen' },
      },
      {
        $push: { seenBy: { userId, seenAt } },
        $set: { status: 'seen' },
      },
    );

    // Reset unread counter for current user's side (by actual participancy
    // in this conversation, not JWT role — see assertConversationAccess).
    const unreadReset = conv.buyerId.toString() === userId ? { buyerUnread: 0 } : { sellerUnread: 0 };
    const updatedConv = await this.convModel.findByIdAndUpdate(conversationId, { $set: unreadReset }, { new: true }).lean();

    this.gateway.emitMessagesSeen(conversationId, userId, lastMessageId);
    // Without this, the reader's own inbox list (this tab or any other) never
    // learns the unread badge should clear until a full refetch.
    if (updatedConv) {
      this.gateway.emitConversationUpdate([conv.buyerId, conv.sellerId], updatedConv);
    }
    // Also clears the notification bell/toast badge for this conversation —
    // previously only the conversation list's own unread counter cleared,
    // leaving the bell stuck showing "1/2/3 new messages" even after the
    // reader had actually opened and read the thread.
    this.notificationsService.markMessageNotificationsRead(userId, NOTIFICATION_TYPES.NEW_MESSAGE, conversationId).catch(() => {});
    return { seen: true };
  }

  async searchMessages(userId: string, role: string, conversationId: string, q: string, callerStoreId?: string | null) {
    if (!q || q.trim().length < 2) throw new BadRequestException('Search query must be at least 2 characters');

    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    const results = await this.msgModel
      .find({
        conversationId,
        type: 'text',
        isDeleted: false,
        deletedByUsers: { $ne: userId },
        text: { $regex: q.trim(), $options: 'i' },
      })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return results;
  }

  // WhatsApp-style toggle: tapping the same emoji you already reacted with
  // removes it; tapping a different emoji replaces your existing one (never
  // more than one reaction per user per message, matching real WhatsApp/
  // Instagram DM behavior).
  async toggleReaction(userId: string, role: string, messageId: string, emoji: string, callerStoreId?: string | null) {
    if (!emoji || !emoji.trim()) throw new BadRequestException('emoji is required');

    const message = await this.getMessageOrThrow(messageId);
    const conv = await this.convModel.findById(message.conversationId);
    if (!conv) throw new NotFoundException('Conversation not found');
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    if (message.isDeleted) throw new BadRequestException('Cannot react to a deleted message');

    const existing = message.reactions.find((r) => r.userId === userId);
    let action: 'added' | 'removed' | 'replaced';
    if (existing && existing.emoji === emoji) {
      message.reactions = message.reactions.filter((r) => r.userId !== userId);
      action = 'removed';
    } else if (existing) {
      existing.emoji = emoji;
      existing.reactedAt = new Date();
      action = 'replaced';
    } else {
      message.reactions.push({ userId, emoji, reactedAt: new Date() });
      action = 'added';
    }

    await message.save();
    this.gateway.emitMessageReaction(message.conversationId, messageId, message.reactions);

    // Notify only on a genuinely new reaction, only if the sender isn't
    // already looking at the thread — same "don't double-buzz someone
    // already watching live" rule sendMessage() follows.
    if (action !== 'removed' && message.senderId !== userId && !(await this.gateway.isOnline(message.senderId))) {
      this.notificationsService.notify({
        recipientId: message.senderId,
        recipientRole: message.senderRole === 'user' ? 'user' : 'seller',
        storeId: conv.storeId,
        type: NOTIFICATION_TYPES.NEW_MESSAGE,
        title: 'New reaction',
        body: `Reacted ${emoji} to your message`,
        data: { conversationId: message.conversationId },
      }).catch(() => {});
    }

    return { reactions: message.reactions };
  }

  // Resolves a URL into a WhatsApp/Instagram-style unfurl card — called by
  // the composer BEFORE send (so the sender sees/can dismiss it), never
  // re-fetched afterward (see sendMessage()'s `dto.linkPreview` handling).
  // Redis-cached per URL for a day: this is publicly-shared page metadata,
  // identical for every sender, so there's no reason to re-fetch the same
  // link repeatedly.
  async getLinkPreview(url: string): Promise<LinkPreviewResult | null> {
    if (!url || !url.trim()) throw new BadRequestException('url is required');
    const trimmed = url.trim();

    const cacheKey = `link-preview:${trimmed}`;
    const cached = await this.redisService.get(cacheKey).catch(() => null);
    if (cached !== null) return cached === 'null' ? null : JSON.parse(cached);

    const result = await fetchLinkPreview(trimmed);
    await this.redisService.set(cacheKey, result ? JSON.stringify(result) : 'null', 24 * 60 * 60).catch(() => {});
    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ATTACHMENTS
  // ═══════════════════════════════════════════════════════════════════════════

  async uploadAttachment(userId: string, role: string, conversationId: string, file: Express.Multer.File, callerStoreId?: string | null) {
    const conv = await this.getConversationOrThrow(conversationId);
    this.assertConversationAccess(conv, userId, role, callerStoreId);

    if (!file) throw new BadRequestException('No file provided');

    const result = await this.uploadService.uploadFile(file);
    return {
      url: result.url,
      publicId: result.publicId,
      resourceType: result.resourceType,
      mimeType: file.mimetype,
      fileName: file.originalname,
      fileSize: file.size,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // MODERATION
  // ═══════════════════════════════════════════════════════════════════════════

  async blockUser(blockerId: string, blockerRole: string, dto: BlockDto) {
    if (blockerId === dto.targetId) throw new BadRequestException('Cannot block yourself');

    const existing = await this.blkModel.findOne({ blockerId, targetId: dto.targetId });
    if (existing) throw new ConflictException('User is already blocked');

    const block = await this.blkModel.create({
      blockerId,
      blockerRole,
      targetId: dto.targetId,
      targetRole: dto.targetRole,
      reason: dto.reason || null,
    });

    // Mirror block state into any existing conversation
    if (blockerRole === 'user') {
      await this.convModel.updateMany(
        { buyerId: blockerId, sellerId: dto.targetId },
        { $set: { blockedByBuyer: true } },
      );
    } else if (blockerRole === 'seller') {
      await this.convModel.updateMany(
        { sellerId: blockerId, buyerId: dto.targetId },
        { $set: { blockedBySeller: true } },
      );
    }
    return block;
  }

  async unblockUser(blockerId: string, targetId: string) {
    const block = await this.blkModel.findOneAndDelete({ blockerId, targetId });
    if (!block) throw new NotFoundException('Block not found');

    // Unblock in conversation
    if (block.blockerRole === 'user') {
      await this.convModel.updateMany(
        { buyerId: blockerId, sellerId: targetId },
        { $set: { blockedByBuyer: false } },
      );
    } else if (block.blockerRole === 'seller') {
      await this.convModel.updateMany(
        { sellerId: blockerId, buyerId: targetId },
        { $set: { blockedBySeller: false } },
      );
    }

    return { unblocked: true };
  }

  async reportTarget(reporterId: string, reporterRole: string, dto: ReportDto) {
    const report = await this.rptModel.create({
      reporterId,
      reporterRole,
      targetType: dto.targetType,
      targetId: dto.targetId,
      reason: dto.reason,
      details: dto.details || null,
    });
    return report;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // ADMIN
  // ═══════════════════════════════════════════════════════════════════════════

  async adminGetConversations(query: any) {
    const page = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(100, parseInt(query.limit) || 30);
    const skip = (page - 1) * limit;

    const filter: any = {};
    if (query.storeId) filter.storeId = query.storeId;
    if (query.buyerId) filter.buyerId = query.buyerId;
    if (query.sellerId) filter.sellerId = query.sellerId;
    if (query.isArchived !== undefined) filter.isArchived = query.isArchived === 'true';

    const [conversations, total] = await Promise.all([
      this.convModel.find(filter).sort({ updatedAt: -1 }).skip(skip).limit(limit).lean(),
      this.convModel.countDocuments(filter),
    ]);

    return { conversations, total, page, limit, pages: Math.ceil(total / limit) };
  }

  async adminGetConversation(conversationId: string) {
    const conv = await this.getConversationOrThrow(conversationId);
    const [buyer, store, messages] = await Promise.all([
      this.db.repositories.userModel.findById(conv.buyerId).select('name profileImage email').lean(),
      this.db.repositories.storeModel.findById(conv.storeId).select('name logo slug badges').lean(),
      this.msgModel.find({ conversationId }).sort({ createdAt: -1 }).limit(50).lean(),
    ]);
    return { ...conv.toObject(), buyer, store, recentMessages: messages.reverse() };
  }

  /** Resolves a messaging-abuse report (user/message/conversation) — the counterpart to admin-moderation's approve/remove for the marketplace-wide queue, scoped to this module's own report types. */
  async adminResolveReport(adminId: string, reportId: string, dto: { resolution?: 'approved' | 'removed'; adminNotes?: string }) {
    const report = await this.rptModel.findByIdAndUpdate(
      reportId,
      {
        $set: {
          status: 'resolved',
          resolution: dto.resolution ?? 'approved',
          adminNotes: dto.adminNotes ?? null,
          reviewedBy: adminId,
          resolvedAt: new Date(),
        },
      },
      { new: true },
    );
    if (!report) throw new NotFoundException('Report not found');
    return report;
  }

  async adminGetReports(query: any) {
    const page = Math.max(1, parseInt(query.page) || 1);
    const limit = Math.min(100, parseInt(query.limit) || 30);
    const skip = (page - 1) * limit;
    const filter: any = {};
    if (query.status) filter.status = query.status;
    if (query.targetType) filter.targetType = query.targetType;

    const [reports, total] = await Promise.all([
      this.rptModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
      this.rptModel.countDocuments(filter),
    ]);
    return { reports, total, page, limit, pages: Math.ceil(total / limit) };
  }
}
