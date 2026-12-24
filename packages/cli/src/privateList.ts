// What `cast private --list` prints. The server answers a page at a time, newest first, and each page is
// printed as it arrives, so an account with thousands of private sessions starts printing at once.

export interface PrivateSession {
  session_id: string;
  short_id?: string;
  title: string;
  updated_at: number;
  message_count: number;
  project_path?: string;
}

export interface PrivatePage {
  conversations: PrivateSession[];
  /** Where the next page starts; null after the last. */
  cursor: string | null;
}

export async function listPrivateSessions(fetchPage: (cursor: string | null) => Promise<PrivatePage>, print: (line: string) => void): Promise<number> {
  let count = 0;
  let cursor: string | null = null;
  do {
    const page: PrivatePage = await fetchPage(cursor);
    if (count === 0 && page.conversations.length) print("\nPrivate conversations, newest first:\n");
    for (const conv of page.conversations) {
      print(`  ${conv.session_id}${conv.short_id ? `  ${conv.short_id}` : ""}`);
      print(`    Title: ${conv.title}`);
      print(`    Updated: ${new Date(conv.updated_at).toLocaleDateString()}`);
      print(`    Messages: ${conv.message_count}`);
      if (conv.project_path) print(`    Project: ${conv.project_path}`);
      print("");
    }
    count += page.conversations.length;
    cursor = page.cursor;
  } while (cursor !== null);

  if (count === 0) {
    print("\nNo private conversations found.");
    print("Mark conversations as private using: cast private <session-id>");
  } else {
    print(`${count} private conversation${count === 1 ? "" : "s"}`);
  }
  return count;
}
