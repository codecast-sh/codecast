// Expo accepts at most 4096 UTF-8 bytes for one serialized push message. Keep
// the wire shape here so a producer's preflight and the actual POST cannot drift.
export const EXPO_PUSH_MESSAGE_MAX_BYTES = 4096;

export type ExpoPushContent = {
  title: string;
  subtitle?: string;
  body: string;
  data?: Record<string, any>;
};

export type ExpoPushArgs = ExpoPushContent & {
  push_token: string;
  channel_id?: string;
  interruption_level?: string;
  badge?: number;
  sound?: string;
  category_id?: string;
  ttl?: number;
};

export function buildExpoPushMessage(args: ExpoPushArgs, content: ExpoPushContent = args): Record<string, any> {
  return {
    to: args.push_token,
    sound: args.sound ?? "default",
    ...(args.category_id ? { categoryId: args.category_id } : {}),
    ...(args.ttl !== undefined ? { ttl: args.ttl } : {}),
    title: content.title,
    ...(content.subtitle ? { subtitle: content.subtitle } : {}),
    body: content.body,
    data: content.data || {},
    priority: "high",
    ...(args.channel_id ? { channelId: args.channel_id } : {}),
    ...(args.interruption_level ? { interruptionLevel: args.interruption_level } : {}),
    ...(args.badge !== undefined ? { badge: args.badge } : {}),
    // The service extension reads the conversation before opening the app.
    ...(args.data?.conversationId ? { mutableContent: true } : {}),
  };
}

export function serializeExpoPushMessage(message: Record<string, any>): string {
  return JSON.stringify(message);
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function expoPushMessageBytes(message: Record<string, any>): number {
  return utf8ByteLength(serializeExpoPushMessage(message));
}
