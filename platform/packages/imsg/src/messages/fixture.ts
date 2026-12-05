import * as fs from "fs";
import * as path from "path";
import { Database } from "bun:sqlite";

// A small archive in the shape Messages.app writes, so every query and every
// command is exercised without Full Disk Access. The columns are chat.db's.

const ARCHIVED_HELLO =
  "040b73747265616d747970656481e803840140848484124e5341747472696275746564537472696e67008484084e534f626a656374008592848484084e53537472696e67019484012b1b68656c6c6f2066726f6d20746865206172636869766520f09f918b86840269490119928484840c4e5344696374696f6e6172790094840169008686";

export const T0 = Date.UTC(2026, 8, 1, 12, 0, 0);
const ns = (ms: number) => (ms - 978_307_200_000) * 1e6;

/** Write a small archive into `dir`: two people, a direct chat, a group, an SMS thread, one empty chat. */
export function buildFixture(dir: string): void {
  const file = new Database(path.join(dir, "chat.db"));
  file.exec(`
    create table handle (ROWID integer primary key autoincrement, id text not null, country text, service text not null, uncanonicalized_id text, person_centric_id text);
    create table chat (ROWID integer primary key autoincrement, guid text unique not null, style integer, state integer, account_id text, chat_identifier text, service_name text, room_name text, account_login text, is_archived integer default 0, display_name text, group_id text, last_read_message_timestamp integer default 0);
    create table message (ROWID integer primary key autoincrement, guid text unique not null, text text, handle_id integer default 0, attributedBody blob, service text, error integer default 0, date integer, date_read integer, date_delivered integer, is_delivered integer default 0, is_from_me integer default 0, is_read integer default 0, is_sent integer default 0, cache_has_attachments integer default 0, is_audio_message integer default 0, item_type integer default 0, other_handle integer default 0, group_title text, group_action_type integer default 0, associated_message_guid text, associated_message_type integer default 0, balloon_bundle_id text, reply_to_guid text, thread_originator_guid text, date_retracted integer default 0, date_edited integer default 0);
    create table chat_handle_join (chat_id integer, handle_id integer, unique(chat_id, handle_id));
    create table chat_message_join (chat_id integer, message_id integer, message_date integer default 0, primary key (chat_id, message_id));
    create table attachment (ROWID integer primary key autoincrement, guid text unique not null, created_date integer default 0, filename text, uti text, mime_type text, transfer_name text, total_bytes integer default 0, is_sticker integer default 0, hide_attachment integer default 0);
    create table message_attachment_join (message_id integer, attachment_id integer, unique(message_id, attachment_id));
  `);
  file.exec(`
    insert into handle (ROWID, id, service) values (1, '+15551230001', 'iMessage'), (2, 'bob@example.com', 'iMessage'), (3, '+15551230002', 'SMS');
    insert into chat (ROWID, guid, style, chat_identifier, service_name, account_login, display_name) values
      (10, 'iMessage;-;+15551230001', 45, '+15551230001', 'iMessage', 'E:me@example.com', null),
      (11, 'iMessage;+;chat123', 43, 'chat123', 'iMessage', 'E:me@example.com', 'Weekend plans'),
      (12, 'SMS;-;+15551230002', 45, '+15551230002', 'SMS', 'P:+15550009999', null),
      (13, 'iMessage;-;nobody@example.com', 45, 'nobody@example.com', 'iMessage', 'E:me@example.com', null);
    insert into chat_handle_join values (10, 1), (11, 1), (11, 2), (12, 3);
  `);
  const insert = file.prepare(
    "insert into message (ROWID, guid, text, handle_id, attributedBody, service, date, is_from_me, is_read, date_read, cache_has_attachments, item_type, group_title, associated_message_guid, associated_message_type, date_edited, thread_originator_guid) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const join = file.prepare("insert into chat_message_join values (?, ?, ?)");
  const rows: Array<[number, number, string, string | null, number, Uint8Array | null, number, number, number, number, number, string | null, string | null, number, number, string | null]> = [
    // id, chat, guid, text, handle, body, at, fromMe, read, dateRead, hasAttach, groupTitle(itemType via text null), assocGuid, assocType, edited, threadOriginator
    [100, 10, "g100", "hi andriana", 0, null, T0, 1, 1, 0, 0, null, null, 0, 0, null],
    [101, 10, "g101", null, 1, Buffer.from(ARCHIVED_HELLO, "hex"), T0 + 60_000, 0, 1, T0 + 61_000, 0, null, null, 0, 0, null],
    [102, 10, "g102", "see you at 7", 1, null, T0 + 120_000, 0, 0, 0, 0, null, null, 0, 0, null],
    [103, 10, "g103", "Loved “see you at 7”", 1, null, T0 + 130_000, 0, 1, 0, 0, null, "p:0/g100", 2000, 0, null],
    [104, 10, "g104", "Liked “see you at 7”", 0, null, T0 + 131_000, 1, 1, 0, 0, null, "p:0/g102", 2001, 0, null],
    [105, 10, "g105", "Removed a like", 0, null, T0 + 132_000, 1, 1, 0, 0, null, "p:0/g102", 3001, 0, null],
    [106, 11, "g106", "who is bringing snacks", 2, null, T0 + 200_000, 0, 0, 0, 0, null, null, 0, 0, null],
    [107, 11, "g107", null, 2, null, T0 + 201_000, 0, 1, 0, 0, "Weekend plans", null, 0, 0, null],
    [108, 11, "g108", "photo", 1, null, T0 + 202_000, 0, 0, 0, 1, null, null, 0, 0, null],
    [109, 12, "g109", "sms hello", 3, null, T0 + 300_000, 0, 0, 0, 0, null, null, 0, 0, null],
    [110, 10, "g110", "edited later", 0, null, T0 + 400_000, 1, 1, 0, 0, null, null, 0, T0 + 401_000, "g102"],
  ];
  for (const r of rows) {
    const [id, chat, guid, text, handle, body, at, fromMe, read, dateRead, hasAttach, groupTitle, assocGuid, assocType, edited, originator] = r;
    insert.run(id, guid, text, handle, body, chat === 12 ? "SMS" : "iMessage", ns(at), fromMe, read, dateRead ? ns(dateRead) : 0, hasAttach, groupTitle ? 2 : 0, groupTitle, assocGuid, assocType, edited ? ns(edited) : 0, originator);
    join.run(chat, id, ns(at));
  }
  const photo = path.join(dir, "IMG_0001.heic");
  fs.writeFileSync(photo, "not really a picture");
  file.exec(`insert into attachment (ROWID, guid, filename, mime_type, transfer_name, total_bytes) values (500, 'a500', '${photo}', 'image/heic', 'IMG_0001.heic', 20);
             insert into message_attachment_join values (108, 500);`);
  file.close();
}
