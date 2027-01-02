/** One transcript row as a conversation view draws it: the server's, or a bubble this window sent. */
export type Message = {
  _id: string;
  message_uuid?: string;
  role: string;
  content?: string;
  timestamp: number;
  thinking?: string;
  tool_calls?: any[];
  tool_results?: any[];
  images?: any[];
  subtype?: string;
  _isOptimistic?: true;
  _isQueued?: true;
  _clientId?: string;
  _isFailed?: true;
  _isLocalQueue?: true;
  /** The server holds the send (the store's settleOptimisticMessage). */
  _isSettled?: true;
  client_id?: string;
  /** The row's server stamp when a bubble was sent (the store's addOptimisticMessage). */
  _sentBaselineTs?: number;
};
