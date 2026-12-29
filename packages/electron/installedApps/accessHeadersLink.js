// The control of a refusal cover (covers.js): Open Access Headers. Codecast >
// Access Headers edits the headers of the server that is chosen, so for an
// app from the chosen server it opens that editor, and for an app from another
// server it offers to switch to that server first (customServer.js asks the
// person and relaunches), or says the server is gone.
const SERVER_GONE = "That server is no longer in Codecast > Server. Add it again, then add its access headers.";

async function openAccessHeadersFor({ record, customServer, known, headersEditor, serverSwitch, dialog }) {
  const server = record && record.page && record.page.server;
  if (!server) return;
  if (server === customServer) return headersEditor.edit();
  if (!known.includes(server)) {
    await dialog.showMessageBox({ type: "warning", message: server, detail: SERVER_GONE, buttons: ["OK"] });
    return;
  }
  const { response } = await dialog.showMessageBox({
    type: "question",
    message: `Switch to ${server}?`,
    detail: "Access Headers belong to the server that is chosen. After the switch, open Codecast > Access Headers.",
    buttons: ["Cancel", "Switch Server"],
    defaultId: 0,
    cancelId: 0,
  });
  if (response === 1) await serverSwitch.use(server);
}

module.exports = { openAccessHeadersFor, SERVER_GONE };
