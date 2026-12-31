// Sessions without memory (Simplified Chinese): the switch, its words and the mark. The phrases of the coverage table
// (contracts/noMemoryLaunch.ts) are answered here by their exact English text; noMemoryWords.test.ts fails on one that has none.
export const noMemoryZhCN: Record<string, string> = {
  "No memory": "无记忆",
  "Starts without memory, fixed for the session": "无记忆启动，整个会话期间不变",
  "{agent}'s own notes are off. Not a sandbox.": "{agent} 自己的笔记已关闭。这不是沙箱。",
  "{agent}'s own notes are not turned off. Not a sandbox.": "{agent} 自己的笔记没有关闭。这不是沙箱。",
  "{agent}'s own notes are not turned off.": "{agent} 自己的笔记没有关闭。",
  "Codecast shows this session no other session, and shows it to no later one.": "Codecast 不会向此会话展示其他会话，也不会向之后的会话展示此会话。",
  "This is not a sandbox. The agent can still open old transcripts and notes as files.": "这不是沙箱。智能体仍可把旧的对话记录和笔记当作文件打开。",
  "{machine} does not report support for this yet. Update Codecast there.": "{machine} 尚未报告支持此功能。请在该设备上更新 Codecast。",
  "That machine": "该设备",
  // The coverage table (contracts/noMemoryLaunch.ts), by its exact sentences.
  "Claude Code's auto memory is off, and so are the notes its subagents keep.": "Claude Code 的自动记忆已关闭，其子智能体保留的笔记也已关闭。",
  "CLAUDE.md files, skills and hooks still load.": "CLAUDE.md 文件、技能和钩子仍会加载。",
  "Codex neither reads its memories nor makes new ones from this session.": "Codex 既不读取自己的记忆，也不会从此会话生成新的记忆。",
  "AGENTS.md still loads.": "AGENTS.md 仍会加载。",
  "Grok's cross-session memory is off.": "Grok 的跨会话记忆已关闭。",
  "Its rules and instruction files still load.": "其规则和指令文件仍会加载。",
  "Gemini writes notes into GEMINI.md files, and its docs name no per-launch switch for that.": "Gemini 会把笔记写入 GEMINI.md 文件，其文档中没有针对单次启动的开关。",
  "Its public docs name no setting for its own notes, so none is turned off.": "其公开文档未列出针对自身笔记的设置，因此没有关闭任何内容。",
  "The hosted assistant runs in codecast's backend, where the server's refusals apply and nothing is kept on a machine.": "托管助手运行在 codecast 的后端，服务器的拒绝规则同样适用，且不会在任何设备上保留内容。",
};
